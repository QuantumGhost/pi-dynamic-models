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
import { createFallbackDiagnosticsStore } from "../../src/adapters/_fallback-diagnostics.js";
import { createDynamicModelsProvider } from "../../src/adapters/_provider-factory.js";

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

describe("Fallback diagnostics: in-memory only, UI dedup/truncation, --fallbacks, modelOverrides & non-TUI stderr", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-dm-fallbacks-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("aggregates, truncates, deduplicates warnings, supports /models-refresh --fallbacks read-only, writes zero disk files, and clears via modelOverrides", async () => {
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
              // 5 unknown models with minimal metadata -> triggers 4-field fallback + truncation (>3)
              { id: "mystery-1" },
              { id: "mystery-2" },
              { id: "mystery-3" },
              { id: "mystery-4" },
              { id: "mystery-5" },
              // Complete metadata without cost -> must NOT warn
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

    const writeModelsJson = (modelOverrides?: Readonly<Record<string, ConfigOverride>>) => {
      writeFileSync(
        path.join(tmpDir, "models.json"),
        JSON.stringify({
          providers: {
            "custom-gw": {
              baseUrl: `${server.url}/v1`,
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

      // Simulate interactive TUI: isNonTui = false -> stderr MUST NEVER be written!
      const stderrLines: string[] = [];
      const diagnostics = createFallbackDiagnosticsStore({
        isNonTui: () => false,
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

      // Initial network refresh discovers 6 models, 5 of which fell back to defaults
      const firstRefresh = await models.refresh({ allowNetwork: true });
      expect(firstRefresh.errors.size).toBe(0);
      expect(fetchHits).toBe(1);

      // Interactive TUI: ZERO writes to stderr, ZERO extra files on disk!
      expect(stderrLines).toEqual([]);
      expect(readdirSync(tmpDir)).toEqual(["models.json"]);

      // Lifecycle event (session_start) emits ONE aggregated truncated warning via ctx.ui.notify
      const notifications: Array<{ readonly message: string; readonly type: string | undefined }> =
        [];
      const makeUiCtx = (hasUI: boolean): RefreshCommandContext => ({
        hasUI,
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

      // Headless hasUI: false never calls ui.notify
      for (const fn of eventHandlers.get("session_start") ?? []) {
        fn(makeUiCtx(false));
      }
      expect(notifications).toHaveLength(0);

      // Interactive hasUI: true emits once with truncation (3 shown + "and 2 more")
      for (const fn of eventHandlers.get("session_start") ?? []) {
        fn(makeUiCtx(true));
      }
      expect(notifications).toHaveLength(1);
      expect(notifications[0]?.type).toBe("warning");
      expect(notifications[0]?.message).toBe(
        "custom-gw: 5 models fell back to default metadata (mystery-1, mystery-2, mystery-3, and 2 more). Run /models-refresh --fallbacks for details or set modelOverrides in models.json.",
      );

      // Repeated lifecycle events (model_select, before_agent_start) with unchanged signature do NOT spam!
      for (const fn of eventHandlers.get("model_select") ?? []) {
        fn(makeUiCtx(true));
      }
      for (const fn of eventHandlers.get("before_agent_start") ?? []) {
        fn(makeUiCtx(true));
      }
      expect(notifications).toHaveLength(1);

      // `/models-refresh --fallbacks` is READ-ONLY (zero extra HTTP hits, zero disk writes)
      const hitsBeforeInspect = fetchHits;
      await refreshHandler?.("--fallbacks", makeUiCtx(true));
      expect(fetchHits).toBe(hitsBeforeInspect);
      expect(readdirSync(tmpDir)).toEqual(["models.json"]);

      const detailNotif = notifications.at(-1);
      expect(detailNotif?.type).toBe("warning");
      expect(detailNotif?.message).toContain("[custom-gw] (5 models)");
      expect(detailNotif?.message).toContain(
        '  - mystery-1: contextWindow=128000, maxTokens=16384, reasoning=false, input=["text"]',
      );
      expect(detailNotif?.message).toContain("  - mystery-5:");
      expect(detailNotif?.message).not.toContain("complete-free");

      // Filtered `--fallbacks unknown-id` reports unknown cleanly without network calls
      await refreshHandler?.("--fallbacks unknown-id", makeUiCtx(true));
      expect(notifications.at(-1)?.message).toContain("Unknown dynamic provider(s): unknown-id");

      // Mixed `--fallbacks custom-gw unknown-extra` shows details + ignored unknown note
      await refreshHandler?.("--fallbacks custom-gw unknown-extra", makeUiCtx(true));
      expect(notifications.at(-1)?.message).toContain("[custom-gw] (5 models)");
      expect(notifications.at(-1)?.message).toContain("Ignored unknown provider(s): unknown-extra");

      // Manual `/models-refresh` re-surfaces the current fallback warning alongside refresh summary
      const countBeforeManual = notifications.length;
      await refreshHandler?.("", makeUiCtx(true));
      expect(notifications.length).toBe(countBeforeManual + 2);
      expect(notifications.at(-2)?.message).toContain("Models refreshed — custom-gw: 6 models");
      expect(notifications.at(-1)?.type).toBe("warning");
      expect(notifications.at(-1)?.message).toContain("custom-gw: 5 models fell back");

      // Add modelOverrides for all 5 mystery models -> conditional 304 refresh clears warning automatically!
      const allFixed: Record<string, ConfigOverride> = {};
      for (let i = 1; i <= 5; i += 1) {
        allFixed[`mystery-${i}`] = {
          contextWindow: 128_000,
          maxTokens: 16_384,
          reasoning: false,
          input: ["text"],
        };
      }
      writeModelsJson(allFixed);
      await models.refresh({ allowNetwork: true });

      await refreshHandler?.("--fallbacks custom-gw", makeUiCtx(true));
      expect(notifications.at(-1)?.type).toBe("info");
      expect(notifications.at(-1)?.message).toBe(
        "No default-metadata fallbacks recorded for: custom-gw.",
      );

      // Still zero extra files written to disk!
      expect(readdirSync(tmpDir)).toEqual(["models.json"]);

      // Shutdown clears diagnostics cleanly
      shutdownHandler?.();
      expect(diagnostics.getReports()).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("emits deduplicated fallback warning to stderr in non-TUI modes without leaking secrets", async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "opaque-model" }] }));
    });

    try {
      const stderrLines: string[] = [];
      const diagnostics = createFallbackDiagnosticsStore({
        isNonTui: () => true,
        writeStderr: (line) => {
          stderrLines.push(line);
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

      const models = createModels();
      models.setProvider(
        createDynamicModelsProvider(config, {
          diagnostics,
          loadCurrentConfig: () => loadEligibleProviderById(tmpDir, "rpc-gw", builtinIds),
        }),
      );

      await models.refresh({ allowNetwork: true });
      await models.refresh({ allowNetwork: true, force: true });

      // Emitted exactly once (deduplicated) and contains zero secrets
      expect(stderrLines).toHaveLength(1);
      expect(stderrLines[0]).toContain("[pi-dynamic-models] rpc-gw: 1 model fell back");
      expect(stderrLines[0]).not.toContain("SUPER_SECRET_HEADER_TOKEN_777");

      // Headless `--fallbacks` writes detailed breakdown to stderr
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
        ui: { notify: () => {} },
        modelRegistry: {
          refresh: async () => ({ aborted: false, errors: new Map() }),
          getAll: () => [],
        },
      });
      expect(stderrLines).toHaveLength(2);
      expect(stderrLines[1]).toContain("[rpc-gw] (1 model)");
      expect(stderrLines[1]).toContain("opaque-model:");
    } finally {
      await server.close();
    }
  });
});
