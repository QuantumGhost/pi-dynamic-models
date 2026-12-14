import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createModels, InMemoryModelsStore, type Provider } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getBuiltinProviderIdSet } from "../../src/adapters/_builtin-providers.js";
import { loadEligibleProviderById } from "../../src/adapters/_config-loader.js";
import {
  type DynamicModelsExtensionHost,
  type FallbackNotificationEvent,
  type NotificationContext,
  type RefreshCommandContext,
  registerDynamicModelsExtension,
} from "../../src/adapters/_extension.js";
import {
  createFallbackDiagnosticsStore,
  type SessionMode,
} from "../../src/adapters/_fallback-diagnostics.js";
import { createDynamicModelsProvider } from "../../src/adapters/_provider-factory.js";
import { KnownWireApi } from "../../src/core/index.js";

function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Expected TCP address"));
        return;
      }
      const tcpAddress: AddressInfo = address;
      resolve({
        url: `http://127.0.0.1:${tcpAddress.port}`,
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            server.close((err) => (err ? rejClose(err) : resClose()));
          }),
      });
    });
  });
}

describe("Fallback diagnostics: delayed UI push, non-destructive overrides, unobserved UX, ctx.mode & publish guards", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-dm-fallbacks-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("pushes UI warnings when background refresh completes AFTER session_start, supports non-destructive modelOverrides add/remove on 304 & offline, rejects unknown flags, and writes zero disk files", async () => {
    let fetchHits = 0;
    const server = await startMockServer((req, res) => {
      if (req.url === "/v1/models") {
        fetchHits += 1;
        if (req.headers["if-none-match"] === '"v1"') {
          res.writeHead(304, { ETag: '"v1"' });
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json", ETag: '"v1"' });
        res.end(
          JSON.stringify({
            data: [
              { id: "mystery-1" },
              { id: "mystery-2" },
              { id: "mystery-3" },
              { id: "mystery-4" },
              // Small context window without max_output_tokens -> clamped maxTokens
              {
                id: "small-ctx",
                context_length: 4096,
                reasoning: false,
                modalities: { input: ["text"], output: ["text"] },
              },
              // Complete metadata without cost -> never warns
              {
                id: "complete-free",
                context_length: 64_000,
                max_output_tokens: 8_192,
                reasoning: false,
                modalities: { input: ["text"], output: ["text"] },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    interface ConfigOverride {
      readonly contextWindow?: number;
      readonly maxTokens?: number;
      readonly reasoning?: boolean;
      readonly input?: readonly string[];
    }

    const writeModelsJson = (
      modelOverrides?: Readonly<Record<string, ConfigOverride>>,
      baseUrl = `${server.url}/v1`,
    ) => {
      writeFileSync(
        path.join(tmpDir, "models.json"),
        JSON.stringify({
          providers: {
            "custom-gw": {
              baseUrl,
              api: "openai-completions",
              headers: { "X-Auth": "token-value" },
              ...(modelOverrides !== undefined ? { modelOverrides } : {}),
            },
          },
        }),
        "utf8",
      );
    };

    try {
      writeModelsJson();

      // Use Pi's native `ctx.mode` (no isNonTui override): binding mode "tui" must suppress stderr!
      const stderrLines: string[] = [];
      const diagnostics = createFallbackDiagnosticsStore({
        writeStderr: (line) => {
          stderrLines.push(line);
        },
      });

      const registered = new Map<string, Provider>();
      const eventHandlers = new Map<
        FallbackNotificationEvent,
        Array<(ctx: NotificationContext) => void>
      >();
      let shutdownHandler: (() => void) | undefined;
      let refreshHandler: ((args: string, ctx: RefreshCommandContext) => Promise<void>) | undefined;

      const host: DynamicModelsExtensionHost = {
        registerProvider: (provider) => {
          registered.set(provider.id, provider);
        },
        unregisterProvider: (name) => {
          registered.delete(name);
        },
        registerCommand: (name, options) => {
          if (name === "models-refresh") {
            refreshHandler = options.handler;
          }
        },
        onShutdown: (handler) => {
          shutdownHandler = handler;
        },
        onLifecycleEvent: (event, handler) => {
          const list = eventHandlers.get(event) ?? [];
          list.push(handler);
          eventHandlers.set(event, list);
        },
      };

      registerDynamicModelsExtension(host, {
        resolveAgentDir: () => tmpDir,
        diagnostics,
      });

      const provider = registered.get("custom-gw");
      expect(provider).toBeDefined();
      if (provider === undefined) return;

      const modelsStore = new InMemoryModelsStore();
      const models = createModels({ modelsStore });
      models.setProvider(provider);

      const notifications: Array<{ readonly message: string; readonly type: string | undefined }> =
        [];
      const makeUiCtx = (hasUI: boolean, mode: SessionMode = "tui"): RefreshCommandContext => ({
        hasUI,
        mode,
        ui: {
          notify: (message, type) => {
            notifications.push({ message, type });
          },
        },
        modelRegistry: {
          refresh: (opts) => models.refresh(opts),
          getAll: () => models.getModels().map((m) => ({ provider: m.provider, id: m.id })),
        },
      });

      // 1. session_start fires BEFORE background network refresh (Pi 1.10.0 startup order)
      for (const fn of eventHandlers.get("session_start") ?? []) {
        fn(makeUiCtx(true, "tui"));
      }
      expect(notifications).toHaveLength(0);

      // Before any HTTP 200 has been observed, `--fallbacks` clearly reports unobserved state (H2)
      await refreshHandler?.("--fallbacks", makeUiCtx(true, "tui"));
      expect(notifications.at(-1)?.type).toBe("info");
      expect(notifications.at(-1)?.message).toContain(
        "No live /v1/models response has been observed yet in this session for: custom-gw",
      );

      // Unknown `--fallback` typo flag is rejected WITHOUT triggering any HTTP refresh (L1)
      await refreshHandler?.("custom-gw --fallback", makeUiCtx(true, "tui"));
      expect(fetchHits).toBe(0);
      expect(notifications.at(-1)?.type).toBe("warning");
      expect(notifications.at(-1)?.message).toContain("Unknown option(s): --fallback");

      // 2. Background network refresh completes AFTER session_start -> IMMEDIATELY pushes UI warning (H1)!
      const countBeforeBgRefresh = notifications.length;
      const firstRefresh = await models.refresh({ allowNetwork: true });
      expect(firstRefresh.errors.size).toBe(0);
      expect(fetchHits).toBe(1);
      expect(notifications.length).toBe(countBeforeBgRefresh + 1);
      expect(notifications.at(-1)?.type).toBe("warning");
      expect(notifications.at(-1)?.message).toBe(
        "custom-gw: 5 models fell back to default metadata (mystery-1, mystery-2, mystery-3, and 2 more). Run /models-refresh --fallbacks for details or set modelOverrides in models.json.",
      );

      // Interactive TUI (`mode: "tui"`): ZERO writes to stderr, ZERO extra files on disk!
      expect(stderrLines).toEqual([]);
      expect(readdirSync(tmpDir)).toEqual(["models.json"]);

      // Repeated lifecycle events with unchanged signature do NOT spam
      const countAfterPush = notifications.length;
      for (const fn of eventHandlers.get("model_select") ?? []) {
        fn(makeUiCtx(true, "tui"));
      }
      for (const fn of eventHandlers.get("before_agent_start") ?? []) {
        fn(makeUiCtx(true, "tui"));
      }
      expect(notifications.length).toBe(countAfterPush);

      // 3. `/models-refresh --fallbacks` shows clamped maxTokens and zero network hits
      const hitsBeforeInspect = fetchHits;
      await refreshHandler?.("--fallbacks", makeUiCtx(true, "tui"));
      expect(fetchHits).toBe(hitsBeforeInspect);
      expect(notifications.at(-1)?.message).toContain(
        "  - small-ctx: maxTokens=4096 (default 16384 clamped)",
      );
      expect(notifications.at(-1)?.message).not.toContain("complete-free");

      // 4. Add modelOverrides for all 5 models -> conditional 304 refresh clears warning non-destructively!
      const allFixed: Record<string, ConfigOverride> = {
        "small-ctx": { maxTokens: 4096 },
      };
      for (let i = 1; i <= 4; i += 1) {
        allFixed[`mystery-${i}`] = {
          contextWindow: 128_000,
          maxTokens: 16_384,
          reasoning: false,
          input: ["text"],
        };
      }
      writeModelsJson(allFixed);
      await models.refresh({ allowNetwork: true }); // 304 path
      await refreshHandler?.("--fallbacks custom-gw", makeUiCtx(true, "tui"));
      expect(notifications.at(-1)?.type).toBe("info");
      expect(notifications.at(-1)?.message).toBe(
        "No default-metadata fallbacks recorded for: custom-gw.",
      );

      // 5. Remove modelOverrides -> offline refresh (`allowNetwork: false`) re-derives & restores warnings (H3)!
      writeModelsJson();
      const countBeforeRestore = notifications.length;
      await models.refresh({ allowNetwork: false });
      expect(notifications.length).toBe(countBeforeRestore + 1);
      expect(notifications.at(-1)?.type).toBe("warning");
      expect(notifications.at(-1)?.message).toContain("custom-gw: 5 models fell back");

      // 6. Changing baseUrl invalidates incompatible cached models and clears stale provider diagnostics (M6)
      writeModelsJson(undefined, `${server.url}/other-endpoint/v1`);
      await models.refresh({ allowNetwork: false });
      expect(diagnostics.getReports(["custom-gw"])).toEqual([]);
      expect(diagnostics.getUnobservedProviders(["custom-gw"])).toEqual(["custom-gw"]);

      // 7. Manual `/models-refresh` after session_start emits summary first and fallback warning ONCE (no duplicate push)
      writeModelsJson(undefined, `${server.url}/v1`);
      const countBeforeManual = notifications.length;
      await refreshHandler?.("", makeUiCtx(true, "tui"));
      const manualNotifs = notifications.slice(countBeforeManual);
      expect(manualNotifs).toHaveLength(2);
      expect(manualNotifs[0]?.type).toBe("info");
      expect(manualNotifs[0]?.message).toContain("Models refreshed — custom-gw: 6 models");
      expect(manualNotifs[1]?.type).toBe("warning");
      expect(manualNotifs[1]?.message).toContain("custom-gw: 5 models fell back");

      // Still zero extra files written to disk!
      expect(readdirSync(tmpDir)).toEqual(["models.json"]);

      // Shutdown clears and unbinds UI cleanly
      shutdownHandler?.();
      expect(diagnostics.getReports()).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("uses ctx.mode !== 'tui' for non-TUI stderr (even on a TTY) and ignores rejected context.publish() calls", async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "opaque-model" }] }));
    });

    try {
      const stderrLines: string[] = [];
      const uiNotifs: string[] = [];
      const diagnostics = createFallbackDiagnosticsStore({
        writeStderr: (line) => {
          stderrLines.push(line);
        },
      });

      // Bind RPC mode (`mode: "rpc"`, `hasUI: true`): non-TUI stderr MUST fire alongside UI notify
      diagnostics.bindSessionUi({
        hasUI: true,
        mode: "rpc",
        ui: {
          notify: (msg) => {
            uiNotifs.push(msg);
          },
        },
      });

      writeFileSync(
        path.join(tmpDir, "models.json"),
        JSON.stringify({
          providers: {
            "rpc-gw": {
              baseUrl: `${server.url}/v1`,
              api: "openai-completions",
              headers: { "X-Secret": "SUPER_SECRET_HEADER_TOKEN_777" },
            },
          },
        }),
        "utf8",
      );

      const builtinIds = getBuiltinProviderIdSet();
      const config = loadEligibleProviderById(tmpDir, "rpc-gw", builtinIds);
      expect(config).toBeDefined();
      if (config === undefined) return;

      const provider = createDynamicModelsProvider(config, {
        diagnostics,
        loadCurrentConfig: () => loadEligibleProviderById(tmpDir, "rpc-gw", builtinIds),
      });

      // Superseded publish returning `false` MUST NOT record diagnostics or emit stderr/UI (M6)
      await provider.refreshModels?.({
        allowNetwork: true,
        signal: new AbortController().signal,
        publish: async () => false,
      });
      expect(stderrLines).toHaveLength(0);
      expect(uiNotifs).toHaveLength(0);
      expect(diagnostics.getUnobservedProviders(["rpc-gw"])).toEqual(["rpc-gw"]);

      // Accepted publish records diagnostics and emits deduplicated stderr + UI once
      const models = createModels();
      models.setProvider(provider);
      await models.refresh({ allowNetwork: true });
      await models.refresh({ allowNetwork: true, force: true });

      expect(stderrLines).toHaveLength(1);
      expect(stderrLines[0]).toContain("[pi-dynamic-models] rpc-gw: 1 model fell back");
      expect(stderrLines[0]).not.toContain("SUPER_SECRET_HEADER_TOKEN_777");
      expect(uiNotifs).toHaveLength(1);

      // Print mode (`mode: "print"`, `hasUI: false`): headless `--fallbacks` writes to stderr
      diagnostics.bindSessionUi({
        hasUI: false,
        mode: "print",
        ui: { notify: () => {} },
      });

      let refreshHandler: ((args: string, ctx: RefreshCommandContext) => Promise<void>) | undefined;
      registerDynamicModelsExtension(
        {
          registerProvider: () => {},
          unregisterProvider: () => {},
          registerCommand: (_name, opts) => {
            refreshHandler = opts.handler;
          },
          onShutdown: () => {},
          onLifecycleEvent: () => {},
        },
        { resolveAgentDir: () => tmpDir, diagnostics },
      );

      await refreshHandler?.("--fallbacks", {
        hasUI: false,
        mode: "print",
        ui: { notify: () => {} },
        modelRegistry: {
          refresh: async () => ({ aborted: false, errors: new Map() }),
          getAll: () => [],
        },
      });
      expect(stderrLines).toHaveLength(2);
      expect(stderrLines[1]).toContain("[rpc-gw] (1 model)");
      expect(stderrLines[1]).toContain("opaque-model:");

      // Headless unknown flag writes sanitized message to stderr
      await refreshHandler?.("--bad-flag", {
        hasUI: false,
        mode: "print",
        ui: { notify: () => {} },
        modelRegistry: {
          refresh: async () => ({ aborted: false, errors: new Map() }),
          getAll: () => [],
        },
      });
      expect(stderrLines.at(-1)).toContain("Unknown option(s): --bad-flag");

      // Unbind cleans up cleanly
      diagnostics.unbindSessionUi();
      expect(KnownWireApi.OpenAICompletions).toBe("openai-completions");
    } finally {
      await server.close();
    }
  });
});
