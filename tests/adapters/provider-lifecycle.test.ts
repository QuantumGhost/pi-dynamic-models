import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  createModels,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  ModelsError,
  type Provider,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareHeaderOnlyStreamOptions } from "../../src/adapters/_api-streams.js";
import { getBuiltinProviderIdSet } from "../../src/adapters/_builtin-providers.js";
import {
  loadEligibleProviderById,
  loadEligibleProviders,
} from "../../src/adapters/_config-loader.js";
import {
  type DynamicModelsExtensionHost,
  formatSafeRefreshError,
  type RefreshCommandContext,
  registerDynamicModelsExtension,
} from "../../src/adapters/_extension.js";
import { fetchRemoteModels, RemoteFetchStatus } from "../../src/adapters/_http-client.js";
import { createDynamicModelsProvider } from "../../src/adapters/_provider-factory.js";
import { resolveConfiguredHeaders } from "../../src/adapters/_value-resolver.js";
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

describe("loadEligibleProviders", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-dm-config-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("loads eligible custom providers from JSONC models.json and skips built-ins & static models", () => {
    writeFileSync(
      path.join(tmpDir, "models.json"),
      `\uFEFF{
        // Line comment
        /* Block
           comment */
        "providers": {
          "my-gw": {
            "name": "My GW",
            "baseUrl": "https://gw.example.com/v1",
            "api": "openai-completions",
            "headers": {
              "X-Escaped": "a$$b$!c",
            },
          },
          "manual-empty": {
            "baseUrl": "https://empty.example.com/v1",
            "models": [],
          },
          "radius-custom": {
            "baseUrl": "https://radius.example.com/v1",
            "oauth": "radius",
          },
          "no-url": {
            "api": "openai-completions",
          },
          "openai": {
            "baseUrl": "https://mirror.example.com/v1",
          },
        },
      }`,
      "utf8",
    );

    const eligible = loadEligibleProviders(tmpDir, getBuiltinProviderIdSet());
    expect(eligible).toEqual([
      {
        id: "my-gw",
        name: "My GW",
        baseUrl: "https://gw.example.com/v1",
        api: KnownWireApi.OpenAICompletions,
        headers: { "X-Escaped": "a$$b$!c" },
        authHeader: false,
      },
    ]);
    expect(loadEligibleProviderById(tmpDir, "my-gw", getBuiltinProviderIdSet())).toEqual(
      eligible[0],
    );
    expect(
      loadEligibleProviderById(tmpDir, "manual-empty", getBuiltinProviderIdSet()),
    ).toBeUndefined();
  });

  it("returns empty array when models.json is missing, invalid JSON, or violates schema (models: null)", () => {
    expect(loadEligibleProviders(tmpDir, getBuiltinProviderIdSet())).toEqual([]);

    writeFileSync(path.join(tmpDir, "models.json"), "{ invalid json", "utf8");
    expect(loadEligibleProviders(tmpDir, getBuiltinProviderIdSet())).toEqual([]);

    writeFileSync(
      path.join(tmpDir, "models.json"),
      JSON.stringify({
        providers: { broken: { baseUrl: "https://example.com/v1", models: null } },
      }),
      "utf8",
    );
    expect(loadEligibleProviders(tmpDir, getBuiltinProviderIdSet())).toEqual([]);
  });
});

describe("resolveConfiguredHeaders (async, cancellable, no permanent caching)", () => {
  it("resolves env templates and async !command headers without caching rotated values", async () => {
    let invocation = 0;
    const executor = async (command: string): Promise<string | undefined> => {
      invocation += 1;
      return `${command}-v${invocation}`;
    };

    const first = await resolveConfiguredHeaders(
      {
        "X-Env": "prefix-${TEST_HEADER_TOKEN}",
        "X-Cmd": "!secret-tool",
      },
      "my-gw",
      { env: { TEST_HEADER_TOKEN: "env-val" }, executeCommand: executor },
    );
    expect(first).toEqual({
      "X-Env": "prefix-env-val",
      "X-Cmd": "secret-tool-v1",
    });

    const second = await resolveConfiguredHeaders({ "X-Cmd": "!secret-tool" }, "my-gw", {
      executeCommand: executor,
    });
    expect(second).toEqual({ "X-Cmd": "secret-tool-v2" });

    // Real shell command execution works asynchronously
    const realShell = await resolveConfiguredHeaders(
      { "X-Shell": "!printf rotated-shell-token" },
      "my-gw",
    );
    expect(realShell).toEqual({ "X-Shell": "rotated-shell-token" });
  });

  it("honors AbortSignal cancellation and throws sanitized ModelsError on missing/failing headers", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      resolveConfiguredHeaders({ "X-Shell": "!sleep 10" }, "my-gw", { signal: controller.signal }),
    ).rejects.toThrow();

    await expect(
      resolveConfiguredHeaders({ "X-Missing": "$DEFINITELY_UNSET_VAR_XYZ" }, "my-gw", {
        env: {},
      }),
    ).rejects.toThrow(ModelsError);

    await expect(
      resolveConfiguredHeaders({ "X-Fail": "!secret-cmd --token SUPER_SECRET_999" }, "my-gw", {
        executeCommand: async () => undefined,
      }),
    ).rejects.toThrow(/Failed to resolve header "X-Fail" for provider "my-gw"/);

    // Real failing shell command resolves to undefined -> sanitized ModelsError
    await expect(resolveConfiguredHeaders({ "X-Exit": "!exit 1" }, "my-gw")).rejects.toThrow(
      /Failed to resolve header "X-Exit" for provider "my-gw"/,
    );
  });
});

describe("fetchRemoteModels security, redirects, pagination & error handling", () => {
  it("blocks cross-origin redirects so x-api-key and custom headers never leak, while allowing bounded same-origin redirects", async () => {
    let victimReceivedRequest = false;
    const victimServer = await startMockServer((_req, res) => {
      victimReceivedRequest = true;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
    });

    const gatewayServer = await startMockServer((req, res) => {
      if (req.url === "/cross/v1/models") {
        res.writeHead(302, { Location: `${victimServer.url}/steal` });
        res.end();
        return;
      }
      if (req.url === "/same/v1/models") {
        res.writeHead(307, { Location: "/same/v1/models-final" });
        res.end();
        return;
      }
      if (req.url === "/same/v1/models-final") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "redirected-ok" }] }));
        return;
      }
      if (req.url === "/loop/v1/models") {
        res.writeHead(302, { Location: "/loop/v1/models" });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      await expect(
        fetchRemoteModels({
          providerId: "ant-cross",
          baseUrl: `${gatewayServer.url}/cross/v1`,
          api: KnownWireApi.AnthropicMessages,
          apiKey: "ant-secret-key",
          resolvedHeaders: { "X-Custom-Secret": "custom-val" },
          authHeader: false,
          force: false,
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/Cross-origin redirect blocked/);

      // Victim origin must NEVER have been contacted
      expect(victimReceivedRequest).toBe(false);

      // Same-origin redirect succeeds
      const sameOrigin = await fetchRemoteModels({
        providerId: "same",
        baseUrl: `${gatewayServer.url}/same/v1`,
        api: KnownWireApi.OpenAICompletions,
        authHeader: false,
        force: false,
        signal: new AbortController().signal,
      });
      expect(sameOrigin.status).toBe(RemoteFetchStatus.Ok);
      if (sameOrigin.status === RemoteFetchStatus.Ok) {
        expect(sameOrigin.entries.map((e) => e.id)).toEqual(["redirected-ok"]);
      }

      // Redirect loop is blocked after max hops
      await expect(
        fetchRemoteModels({
          providerId: "loop",
          baseUrl: `${gatewayServer.url}/loop/v1`,
          api: KnownWireApi.OpenAICompletions,
          authHeader: false,
          force: false,
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/Too many redirects/);

      // Redirect without Location, timeout, network error, invalid JSON/schema, pagination HTTP error
      await expect(
        fetchRemoteModels({
          providerId: "no-loc",
          baseUrl: "https://example.com/v1",
          api: KnownWireApi.OpenAICompletions,
          authHeader: false,
          force: false,
          signal: new AbortController().signal,
          fetchFn: async () => new Response("", { status: 302 }),
        }),
      ).rejects.toThrow(/Redirect without Location/);

      await expect(
        fetchRemoteModels({
          providerId: "timeout",
          baseUrl: "https://example.com/v1",
          api: KnownWireApi.OpenAICompletions,
          authHeader: false,
          force: false,
          signal: new AbortController().signal,
          fetchFn: async () => {
            const err = new Error("timeout");
            err.name = "TimeoutError";
            throw err;
          },
        }),
      ).rejects.toThrow(/timed out/);

      await expect(
        fetchRemoteModels({
          providerId: "net",
          baseUrl: "https://example.com/v1",
          api: KnownWireApi.OpenAICompletions,
          authHeader: false,
          force: false,
          signal: new AbortController().signal,
          fetchFn: async () => {
            throw new TypeError("offline");
          },
        }),
      ).rejects.toThrow(/Network error/);

      await expect(
        fetchRemoteModels({
          providerId: "bad-json",
          baseUrl: "https://example.com/v1",
          api: KnownWireApi.OpenAICompletions,
          authHeader: false,
          force: false,
          signal: new AbortController().signal,
          fetchFn: async () => new Response("{bad", { status: 200 }),
        }),
      ).rejects.toThrow(/not valid JSON/);

      await expect(
        fetchRemoteModels({
          providerId: "bad-schema",
          baseUrl: "https://example.com/v1",
          api: KnownWireApi.OpenAICompletions,
          authHeader: false,
          force: false,
          signal: new AbortController().signal,
          fetchFn: async () => new Response(JSON.stringify({ nope: true }), { status: 200 }),
        }),
      ).rejects.toThrow(/does not match/);

      let pageCalls = 0;
      await expect(
        fetchRemoteModels({
          providerId: "paged-fail",
          baseUrl: "https://example.com/v1",
          api: KnownWireApi.OpenAICompletions,
          authHeader: false,
          force: false,
          signal: new AbortController().signal,
          fetchFn: async () => {
            pageCalls += 1;
            if (pageCalls === 1) {
              return new Response(
                JSON.stringify({ data: [{ id: "m1" }], has_more: true, last_id: "m1" }),
                { status: 200 },
              );
            }
            return new Response("err", { status: 502 });
          },
        }),
      ).rejects.toThrow(/pagination failed with HTTP 502/);
    } finally {
      await gatewayServer.close();
      await victimServer.close();
    }
  });

  it("paginates Anthropic-style has_more + last_id responses, omits ETag on multi-page catalogs, and detects cursor loops", async () => {
    const requestedUrls: string[] = [];
    const receivedIfNoneMatch: Array<string | undefined> = [];

    const server = await startMockServer((req, res) => {
      const url = req.url ?? "";
      requestedUrls.push(url);
      receivedIfNoneMatch.push(req.headers["if-none-match"]);

      if (url === "/paged/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json", ETag: '"page-1-etag"' });
        res.end(
          JSON.stringify({
            data: [{ id: "m-1" }, { id: "m-2" }],
            has_more: true,
            last_id: "m-2",
          }),
        );
        return;
      }
      if (url === "/paged/v1/models?after_id=m-2") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "m-3" }],
            has_more: false,
            last_id: "m-3",
          }),
        );
        return;
      }
      if (url.startsWith("/cursor-loop/v1/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "m-loop" }],
            has_more: true,
            last_id: "same-cursor",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const result = await fetchRemoteModels({
        providerId: "paged-ant",
        baseUrl: `${server.url}/paged`,
        api: KnownWireApi.AnthropicMessages,
        apiKey: "ant-k",
        authHeader: false,
        etag: '"old-etag"',
        force: false,
        signal: new AbortController().signal,
      });

      expect(result.status).toBe(RemoteFetchStatus.Ok);
      if (result.status === RemoteFetchStatus.Ok) {
        expect(result.entries.map((e) => e.id)).toEqual(["m-1", "m-2", "m-3"]);
        // Multi-page responses must NOT persist page-1 ETag
        expect(result.etag).toBeUndefined();
      }
      expect(requestedUrls).toEqual(["/paged/v1/models", "/paged/v1/models?after_id=m-2"]);
      // Page 2 must NOT send If-None-Match
      expect(receivedIfNoneMatch).toEqual(['"old-etag"', undefined]);

      await expect(
        fetchRemoteModels({
          providerId: "loop-ant",
          baseUrl: `${server.url}/cursor-loop`,
          api: KnownWireApi.AnthropicMessages,
          authHeader: false,
          force: true,
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/Pagination loop detected/);
    } finally {
      await server.close();
    }
  });

  it("supports HTTP 200, ETag 304 Not Modified, force bypass, Anthropic fallback, and sanitized errors", async () => {
    let requestCount = 0;
    let lastAuthHeader: string | undefined;
    let lastIfNoneMatch: string | undefined;
    let anthropicTriedV1 = false;

    const server = await startMockServer((req, res) => {
      requestCount += 1;
      lastAuthHeader = req.headers.authorization;
      lastIfNoneMatch = req.headers["if-none-match"];

      if (req.url === "/v1/models") {
        if (req.headers["if-none-match"] === '"etag-1"') {
          res.writeHead(304, { ETag: '"etag-1"' });
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/json",
          ETag: '"etag-1"',
          "Last-Modified": "Mon, 14 Dec 2026 00:00:00 GMT",
        });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "acme/model-1",
                name: "Acme Model 1",
                context_length: 256_000,
                max_output_tokens: 32_000,
                modalities: { input: ["text", "image"], output: ["text"] },
                pricing: { prompt: "0.000002", completion: "0.000006" },
                reasoning: true,
              },
            ],
          }),
        );
        return;
      }

      if (req.url === "/anthropic/v1/models") {
        anthropicTriedV1 = true;
        res.writeHead(404);
        res.end("not found");
        return;
      }

      if (req.url === "/anthropic/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "claude-proxy-model", display_name: "Claude Proxy" }],
          }),
        );
        return;
      }

      res.writeHead(500);
      res.end("internal error with sensitive-body-secret");
    });

    try {
      const modelsStore = new InMemoryModelsStore();
      const credentials = new InMemoryCredentialStore();
      await credentials.modify("acme", async () => ({
        type: "api_key",
        key: "super-secret-api-key",
      }));

      const models = createModels({ credentials, modelsStore });
      const provider = createDynamicModelsProvider(
        {
          id: "acme",
          name: "Acme Gateway",
          baseUrl: `${server.url}/v1`,
          api: KnownWireApi.OpenAICompletions,
          authHeader: false,
        },
        { now: () => 1_700_000_000_000 },
      );
      models.setProvider(provider);

      // Phase 1: offline refresh with empty store -> 0 models, 0 HTTP calls
      const offlineResult = await models.refresh({ allowNetwork: false });
      expect(offlineResult.errors.size).toBe(0);
      expect(models.getModels("acme")).toHaveLength(0);
      expect(requestCount).toBe(0);

      // Phase 2: network refresh populates models & persists into modelsStore
      const onlineResult = await models.refresh({ allowNetwork: true });
      expect(onlineResult.errors.size).toBe(0);
      expect(requestCount).toBe(1);
      expect(lastAuthHeader).toBe("Bearer super-secret-api-key");
      expect(models.getModels("acme")).toHaveLength(1);
      expect(models.getModel("acme", "acme/model-1")?.contextWindow).toBe(256_000);

      const stored = await modelsStore.read("acme");
      expect(stored?.etag).toBe('"etag-1"');
      expect(stored?.lastModified).toBe(Date.parse("Mon, 14 Dec 2026 00:00:00 GMT"));
      expect(stored?.models).toHaveLength(1);

      // Phase 3: conditional refresh returns 304 and preserves models
      const cachedResult = await models.refresh({ allowNetwork: true });
      expect(cachedResult.errors.size).toBe(0);
      expect(lastIfNoneMatch).toBe('"etag-1"');
      expect(models.getModels("acme")).toHaveLength(1);

      // Phase 4: forced refresh omits If-None-Match
      const forcedResult = await models.refresh({ allowNetwork: true, force: true });
      expect(forcedResult.errors.size).toBe(0);
      expect(lastIfNoneMatch).toBeUndefined();

      // Phase 5: fresh provider instance restores cached models offline without network
      const models2 = createModels({ credentials, modelsStore });
      models2.setProvider(
        createDynamicModelsProvider({
          id: "acme",
          name: "Acme Gateway",
          baseUrl: `${server.url}/v1`,
          api: KnownWireApi.OpenAICompletions,
          authHeader: false,
        }),
      );
      await models2.refresh({ allowNetwork: false });
      expect(models2.getModels("acme")).toHaveLength(1);

      // Anthropic fallback from /v1/models (404) -> /models (200)
      const antResult = await fetchRemoteModels({
        providerId: "ant",
        baseUrl: `${server.url}/anthropic`,
        api: KnownWireApi.AnthropicMessages,
        apiKey: "ant-secret",
        authHeader: false,
        force: false,
        signal: new AbortController().signal,
      });
      expect(anthropicTriedV1).toBe(true);
      expect(antResult.status).toBe(RemoteFetchStatus.Ok);
      if (antResult.status === RemoteFetchStatus.Ok) {
        expect(antResult.entries[0]?.id).toBe("claude-proxy-model");
      }

      // Error message never leaks credentials or raw error body
      let caughtError: Error | undefined;
      try {
        await fetchRemoteModels({
          providerId: "broken",
          baseUrl: `${server.url}/broken/v1`,
          api: KnownWireApi.OpenAICompletions,
          apiKey: "top-secret-key-999",
          authHeader: false,
          force: false,
          signal: new AbortController().signal,
        });
      } catch (err) {
        caughtError = err instanceof Error ? err : undefined;
      }
      expect(caughtError).toBeInstanceOf(ModelsError);
      expect(caughtError?.message).toContain("HTTP 500");
      expect(caughtError?.message).not.toContain("top-secret-key-999");
      expect(caughtError?.message).not.toContain("sensitive-body-secret");
    } finally {
      await server.close();
    }
  });
});

describe("Provider hot-reload, header-only auth, cache provenance & empty-cache 304", () => {
  it("re-reads live models.json on refresh, enforces opt-out, ignores stale cache on baseUrl/api change, and errors on unexpected empty-cache 304", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-dm-reload-"));
    const observedRequests: Array<{
      readonly url: string;
      readonly customHeader: string | undefined;
      readonly ifNoneMatch: string | undefined;
    }> = [];

    const server = await startMockServer((req, res) => {
      const url = req.url ?? "";
      observedRequests.push({
        url,
        customHeader:
          typeof req.headers["x-tenant"] === "string" ? req.headers["x-tenant"] : undefined,
        ifNoneMatch: req.headers["if-none-match"],
      });

      if (url === "/old/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json", ETag: '"old-etag"' });
        res.end(JSON.stringify({ data: [{ id: "old-model" }] }));
        return;
      }
      if (url === "/new/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json", ETag: '"new-etag"' });
        res.end(JSON.stringify({ data: [{ id: "new-model" }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    interface TestProviderEntry {
      readonly baseUrl: string;
      readonly api: string;
      readonly headers?: Readonly<Record<string, string>>;
      readonly models?: readonly [];
    }

    try {
      const writeConfig = (providerEntry: TestProviderEntry) => {
        writeFileSync(
          path.join(tmpDir, "models.json"),
          JSON.stringify({ providers: { dyn: providerEntry } }),
          "utf8",
        );
      };

      writeConfig({
        baseUrl: `${server.url}/old/v1`,
        api: "openai-completions",
        headers: { "X-Tenant": "old-secret-header" },
      });

      const builtinIds = getBuiltinProviderIdSet();
      const initialConfig = loadEligibleProviderById(tmpDir, "dyn", builtinIds);
      expect(initialConfig).toBeDefined();
      if (initialConfig === undefined) return;

      const modelsStore = new InMemoryModelsStore();
      const credentials = new InMemoryCredentialStore();
      const models = createModels({ credentials, modelsStore });
      models.setProvider(
        createDynamicModelsProvider(initialConfig, {
          loadCurrentConfig: () => loadEligibleProviderById(tmpDir, "dyn", builtinIds),
        }),
      );

      // 1. Header-only provider (no apiKey, no auth.json) STILL triggers network refresh!
      const first = await models.refresh({ allowNetwork: true });
      expect(first.errors.size).toBe(0);
      expect(models.getModels("dyn").map((m) => m.id)).toEqual(["old-model"]);
      expect(observedRequests[0]?.customHeader).toBe("old-secret-header");

      // 2. Hot-edit models.json: change baseUrl AND swap to a new header
      writeConfig({
        baseUrl: `${server.url}/new/v1`,
        api: "openai-completions",
        headers: { "X-New-Auth": "new-header-token" },
      });

      const second = await models.refresh({ allowNetwork: true });
      expect(second.errors.size).toBe(0);
      expect(models.getModels("dyn").map((m) => m.id)).toEqual(["new-model"]);
      // Must NOT send old header or old ETag to the new endpoint!
      const newEndpointCalls = observedRequests.filter((r) => r.url === "/new/v1/models");
      expect(newEndpointCalls).toHaveLength(1);
      expect(newEndpointCalls[0]?.customHeader).toBeUndefined();
      expect(newEndpointCalls[0]?.ifNoneMatch).toBeUndefined();

      // 3. Hot-edit models.json: add `"models": []` opt-out -> clears dynamic models, 0 new HTTP requests!
      writeConfig({
        baseUrl: `${server.url}/new/v1`,
        api: "openai-completions",
        models: [],
      });
      const countBeforeOptOut = observedRequests.length;
      const third = await models.refresh({ allowNetwork: true, force: true });
      expect(third.errors.size).toBe(0);
      expect(observedRequests.length).toBe(countBeforeOptOut);
      expect(models.getModels("dyn")).toEqual([]);
      expect(await modelsStore.read("dyn")).toBeUndefined();
    } finally {
      await server.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("treats providers with neither credentials nor custom headers as unconfigured and supports header-only streaming", async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "header-only-model" }] }));
    });

    try {
      // Provider with no apiKey, no auth.json, and no custom headers stays unconfigured (Pi core convention)
      const models = createModels();
      models.setProvider(
        createDynamicModelsProvider({
          id: "unconfigured-no-auth",
          name: "Unconfigured No Auth",
          baseUrl: `${server.url}/v1`,
          api: KnownWireApi.OpenAICompletions,
          authHeader: false,
        }),
      );
      expect(await models.checkAuth("unconfigured-no-auth")).toBeUndefined();
      const skipped = await models.refresh({ allowNetwork: true });
      expect(skipped.errors.size).toBe(0);
      expect(models.getModels("unconfigured-no-auth")).toEqual([]);

      // Empty headers object also stays unconfigured
      models.setProvider(
        createDynamicModelsProvider({
          id: "empty-headers",
          name: "Empty Headers",
          baseUrl: `${server.url}/v1`,
          api: KnownWireApi.OpenAICompletions,
          headers: {},
          authHeader: false,
        }),
      );
      expect(await models.checkAuth("empty-headers")).toBeUndefined();

      // Header-only with non-empty headers IS configured and fetches models
      models.setProvider(
        createDynamicModelsProvider({
          id: "header-only",
          name: "Header Only",
          baseUrl: `${server.url}/v1`,
          api: KnownWireApi.OpenAICompletions,
          headers: { "X-Proxy-Token": "proxy-val" },
          authHeader: false,
        }),
      );
      expect(await models.checkAuth("header-only")).toEqual({
        type: "api_key",
        source: "configured headers",
      });
      const refresh = await models.refresh({ allowNetwork: true });
      expect(refresh.errors.size).toBe(0);
      expect(models.getModels("header-only").map((m) => m.id)).toEqual(["header-only-model"]);

      // Header-only with missing env var reports unconfigured in checkAuth & resolve
      const headerProvider = createDynamicModelsProvider({
        id: "header-missing-env",
        name: "Header Missing Env",
        baseUrl: `${server.url}/v1`,
        api: KnownWireApi.OpenAICompletions,
        headers: { "X-Key": "$UNSET_CUSTOM_HEADER_KEY_XYZ" },
        authHeader: false,
      });
      const dummyAuthCtx = { env: async () => undefined, fileExists: async () => false };
      expect(
        await headerProvider.auth.apiKey?.check?.({
          ctx: dummyAuthCtx,
          signal: new AbortController().signal,
        }),
      ).toBeUndefined();
      expect(
        await headerProvider.auth.apiKey?.resolve({
          ctx: dummyAuthCtx,
          signal: new AbortController().signal,
        }),
      ).toBeUndefined();

      // Verify header-only stream options leave headerless requests untouched and only strip
      // fabricated auth headers when custom headers are present without apiKey
      expect(
        prepareHeaderOnlyStreamOptions(KnownWireApi.OpenAICompletions, undefined),
      ).toBeUndefined();
      expect(prepareHeaderOnlyStreamOptions(KnownWireApi.OpenAICompletions, {})).toEqual({});
      expect(
        prepareHeaderOnlyStreamOptions(KnownWireApi.OpenAICompletions, {
          headers: { "X-Proxy": "1" },
        }),
      ).toEqual({
        apiKey: "unused",
        headers: { Authorization: null, "X-Proxy": "1" },
      });
      expect(
        prepareHeaderOnlyStreamOptions(KnownWireApi.OpenAICompletions, {
          headers: { Authorization: "Bearer custom" },
        }),
      ).toEqual({ headers: { Authorization: "Bearer custom" } });
      expect(
        prepareHeaderOnlyStreamOptions(KnownWireApi.AnthropicMessages, {
          headers: { "X-Proxy": "1" },
        }),
      ).toEqual({
        apiKey: "unused",
        headers: { "x-api-key": null, "X-Proxy": "1" },
      });
      expect(
        prepareHeaderOnlyStreamOptions(KnownWireApi.OpenAICompletions, { apiKey: "real-key" }),
      ).toEqual({ apiKey: "real-key" });

      // Repeated unexpected 304 without cached models throws ModelsError instead of persisting []
      const always304Provider = createDynamicModelsProvider(
        {
          id: "always-304",
          name: "Always 304",
          baseUrl: "https://example.com/v1",
          api: KnownWireApi.OpenAICompletions,
          authHeader: false,
        },
        {
          fetchFn: async () => new Response(null, { status: 304 }),
        },
      );
      await expect(
        always304Provider.refreshModels?.({
          allowNetwork: true,
          signal: new AbortController().signal,
          publish: async () => true,
        }),
      ).rejects.toThrow(/Unexpected HTTP 304/);

      // Exercise login & credential.env resolution
      const loggedIn = await headerProvider.auth.apiKey?.login?.({
        prompt: async () => "entered-key",
        notify: () => {},
        signal: new AbortController().signal,
      });
      expect(loggedIn).toEqual({ type: "api_key", key: "entered-key" });
      expect(
        await headerProvider.auth.apiKey?.resolve({
          ctx: dummyAuthCtx,
          credential: { type: "api_key", key: "k", env: { A: "1" } },
          signal: new AbortController().signal,
        }),
      ).toEqual({
        auth: { apiKey: "k" },
        env: { A: "1" },
        source: "stored credential",
      });
    } finally {
      await server.close();
    }
  });
});

describe("registerDynamicModelsExtension, session_shutdown & sanitized /models-refresh errors", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-dm-ext-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("registers/unregisters providers cleanly, handles session_shutdown, and never leaks !command args in /models-refresh errors", async () => {
    writeFileSync(
      path.join(tmpDir, "models.json"),
      JSON.stringify({
        providers: {
          "gw-one": { baseUrl: "https://one.example.com/v1", api: "openai-completions" },
          "gw-two": { baseUrl: "https://two.example.com/v1", models: [] },
        },
      }),
      "utf8",
    );

    const registeredProviders = new Map<string, Provider>();
    const unregisteredIds: string[] = [];
    let shutdownHandler: (() => void) | undefined;
    let refreshHandler: ((args: string, ctx: RefreshCommandContext) => Promise<void>) | undefined;

    const host: DynamicModelsExtensionHost = {
      registerProvider: (provider) => {
        registeredProviders.set(provider.id, provider);
      },
      unregisterProvider: (providerName) => {
        registeredProviders.delete(providerName);
        unregisteredIds.push(providerName);
      },
      registerCommand: (name, options) => {
        if (name === "models-refresh") {
          refreshHandler = options.handler;
        }
      },
      onShutdown: (handler) => {
        shutdownHandler = handler;
      },
      onLifecycleEvent: () => {},
    };

    registerDynamicModelsExtension(host, { resolveAgentDir: () => tmpDir });

    expect([...registeredProviders.keys()]).toEqual(["gw-one"]);
    expect(refreshHandler).toBeDefined();

    const notifications: Array<{ readonly message: string; readonly type: string | undefined }> =
      [];
    const makeCtx = (
      hasUI: boolean,
      errors: ReadonlyMap<string, Error> = new Map(),
      aborted = false,
    ): RefreshCommandContext => ({
      hasUI,
      ui: {
        notify: (message, type) => {
          notifications.push({ message, type });
        },
      },
      modelRegistry: {
        refresh: async () => ({ aborted, errors }),
        getAll: () => [{ provider: "gw-one", id: "m1" }],
      },
    });

    await refreshHandler?.("", makeCtx(true));
    expect(notifications.at(-1)).toEqual({
      message: "Models refreshed — gw-one: 1 models",
      type: "info",
    });

    // Upstream error containing sensitive !command text MUST NOT leak into UI notification
    const leakedCmdError = new Error(
      'Command "!op read op://vault/prod --token SYNTHETIC_SECRET_MARKER_98765" failed',
    );
    await refreshHandler?.("gw-one", makeCtx(true, new Map([["gw-one", leakedCmdError]])));
    const lastNotif = notifications.at(-1);
    expect(lastNotif?.type).toBe("warning");
    expect(lastNotif?.message).not.toContain("SYNTHETIC_SECRET_MARKER_98765");
    expect(lastNotif?.message).not.toContain("op://vault");
    expect(lastNotif?.message).toContain("gw-one: failed (refresh failed)");

    // Safe ModelsError categories are surfaced cleanly without leaking secrets
    expect(formatSafeRefreshError(new ModelsError("auth", "raw auth secret"))).toBe(
      "authentication or header resolution failed",
    );
    expect(formatSafeRefreshError(new ModelsError("oauth", "raw oauth token"))).toBe(
      "OAuth token refresh failed",
    );
    expect(
      formatSafeRefreshError(
        new ModelsError("model_source", 'Model list request failed with HTTP 502 for provider "x"'),
      ),
    ).toBe("HTTP 502");
    expect(
      formatSafeRefreshError(new ModelsError("model_source", "Cross-origin redirect blocked")),
    ).toBe("cross-origin redirect blocked");
    expect(
      formatSafeRefreshError(new ModelsError("model_source", "Model list request timed out")),
    ).toBe("request timed out");
    expect(formatSafeRefreshError(new ModelsError("model_source", "Too many redirects"))).toBe(
      "redirect error",
    );
    expect(
      formatSafeRefreshError(new ModelsError("model_source", "Pagination loop detected")),
    ).toBe("pagination error");
    expect(
      formatSafeRefreshError(new ModelsError("model_source", "Invalid model list payload: bad")),
    ).toBe("invalid /v1/models payload");
    expect(formatSafeRefreshError(new ModelsError("model_source", "Network error fetching"))).toBe(
      "network error",
    );
    expect(formatSafeRefreshError(new ModelsError("model_source", "other source failure"))).toBe(
      "model catalog refresh failed",
    );

    await refreshHandler?.("unknown-id", makeCtx(true));
    expect(notifications.at(-1)?.type).toBe("warning");
    expect(notifications.at(-1)?.message).toContain("Unknown dynamic provider");

    await refreshHandler?.("gw-one, unknown-extra", makeCtx(true));
    expect(notifications.at(-1)?.message).toContain("ignored unknown: unknown-extra");

    await refreshHandler?.("gw-one", makeCtx(true, new Map(), true));
    expect(notifications.at(-1)?.message).toContain("cancelled");

    const countBefore = notifications.length;
    await refreshHandler?.("", makeCtx(false));
    expect(notifications.length).toBe(countBefore);

    // Hot-removing gw-one from models.json unregisters it on next /models-refresh
    writeFileSync(path.join(tmpDir, "models.json"), JSON.stringify({ providers: {} }), "utf8");
    await refreshHandler?.("", makeCtx(true));
    expect(unregisteredIds).toContain("gw-one");
    expect(notifications.at(-1)?.message).toContain("No dynamic providers registered");

    // Re-add gw-one, sync via /models-refresh, and verify offline settle runs before forced network refresh
    const recordedRefreshCalls: Array<{
      readonly allowNetwork?: boolean;
      readonly force?: boolean;
      readonly providers?: readonly string[];
    }> = [];
    writeFileSync(
      path.join(tmpDir, "models.json"),
      JSON.stringify({
        providers: { "gw-one": { baseUrl: "https://one.example.com/v1" } },
      }),
      "utf8",
    );
    await refreshHandler?.("", {
      hasUI: true,
      ui: {
        notify: (message, type) => {
          notifications.push({ message, type });
        },
      },
      modelRegistry: {
        refresh: async (opts) => {
          recordedRefreshCalls.push({
            ...(opts?.allowNetwork !== undefined ? { allowNetwork: opts.allowNetwork } : {}),
            ...(opts?.force !== undefined ? { force: opts.force } : {}),
            ...(opts?.providers !== undefined ? { providers: opts.providers } : {}),
          });
          return { aborted: false, errors: new Map() };
        },
        getAll: () => [{ provider: "gw-one", id: "m1" }],
      },
    });
    expect(registeredProviders.has("gw-one")).toBe(true);
    expect(recordedRefreshCalls).toEqual([
      { allowNetwork: false },
      { providers: ["gw-one"], allowNetwork: true, force: true },
    ]);

    // Subsequent /models-refresh with no provider changes skips the offline settle pass
    recordedRefreshCalls.length = 0;
    await refreshHandler?.("", {
      hasUI: true,
      ui: { notify: () => {} },
      modelRegistry: {
        refresh: async (opts) => {
          recordedRefreshCalls.push({
            ...(opts?.allowNetwork !== undefined ? { allowNetwork: opts.allowNetwork } : {}),
            ...(opts?.force !== undefined ? { force: opts.force } : {}),
            ...(opts?.providers !== undefined ? { providers: opts.providers } : {}),
          });
          return { aborted: false, errors: new Map() };
        },
        getAll: () => [{ provider: "gw-one", id: "m1" }],
      },
    });
    expect(recordedRefreshCalls).toEqual([
      { providers: ["gw-one"], allowNetwork: true, force: true },
    ]);

    shutdownHandler?.();
    expect(registeredProviders.size).toBe(0);
  });
});
