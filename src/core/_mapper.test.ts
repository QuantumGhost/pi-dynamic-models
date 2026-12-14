import { describe, expect, it } from "vitest";
import { createBuiltinCatalogIndex } from "./_builtin-catalog.js";
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, KnownWireApi } from "./_enums.js";
import { isChatCapableRemoteModel, mapRemoteModelEntry, mapRemoteModels } from "./_mapper.js";
import { parseRemoteModelsJson, RemotePayloadErrorKind } from "./_remote-models-schema.js";

describe("parseRemoteModelsJson", () => {
  it("accepts { data: [...] } with pagination metadata and bare arrays", () => {
    const wrapped = parseRemoteModelsJson(
      JSON.stringify({
        data: [{ id: "m1" }],
        has_more: true,
        first_id: "m1",
        last_id: "m1",
      }),
    );
    expect(wrapped).toEqual({
      ok: true,
      entries: [{ id: "m1" }],
      hasMore: true,
      lastId: "m1",
    });

    const blankLastId = parseRemoteModelsJson(
      JSON.stringify({
        data: [{ id: "m1" }],
        has_more: false,
        last_id: "   ",
      }),
    );
    expect(blankLastId).toEqual({
      ok: true,
      entries: [{ id: "m1" }],
      hasMore: false,
    });

    const bare = parseRemoteModelsJson(JSON.stringify([{ id: "m2" }]));
    expect(bare).toEqual({
      ok: true,
      entries: [{ id: "m2" }],
      hasMore: false,
    });
  });

  it("reports InvalidJson and InvalidSchema cleanly", () => {
    expect(parseRemoteModelsJson("{oops")).toEqual({
      ok: false,
      errorKind: RemotePayloadErrorKind.InvalidJson,
    });
    expect(parseRemoteModelsJson(JSON.stringify({ data: [{ id: "" }] }))).toEqual({
      ok: false,
      errorKind: RemotePayloadErrorKind.InvalidSchema,
    });
  });
});

describe("isChatCapableRemoteModel", () => {
  const catalog = createBuiltinCatalogIndex([], [{ id: "jev-1.14", provider: "opencode-go" }]);

  it("excludes embeddings, decisions, classifiers, batch suffixes, non-text modalities, and known non-chat models", () => {
    expect(isChatCapableRemoteModel({ id: "emb", type: "embedding" })).toBe(false);
    expect(isChatCapableRemoteModel({ id: "dec", type: "decision" })).toBe(false);
    expect(isChatCapableRemoteModel({ id: "cls", type: "classifier" })).toBe(false);
    expect(isChatCapableRemoteModel({ id: "openai/gpt-6:batch" })).toBe(false);
    expect(isChatCapableRemoteModel({ id: "gpt-b", endpoints: ["/api/v1/batches"] })).toBe(false);
    expect(
      isChatCapableRemoteModel({ id: "img", modalities: { input: ["text"], output: ["image"] } }),
    ).toBe(false);
    expect(
      isChatCapableRemoteModel({
        id: "img-arch",
        architecture: { modality: "text->image" },
      }),
    ).toBe(false);
    expect(isChatCapableRemoteModel({ id: "text-embedding-3-small", type: "model" })).toBe(false);
    expect(
      isChatCapableRemoteModel(
        { id: "jev-1.14", type: "model" },
        { builtinCatalog: catalog, preferredProvider: "opencode-go" },
      ),
    ).toBe(false);
    expect(
      isChatCapableRemoteModel({
        id: "chat-1",
        type: "chat",
        endpoints: ["/api/v1/chat/completions", "/api/v1/batches"],
        modalities: { input: ["text"], output: ["text"] },
      }),
    ).toBe(true);
  });
});

describe("mapRemoteModelEntry & mapRemoteModels", () => {
  const builtinCatalog = createBuiltinCatalogIndex([
    {
      id: "claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      provider: "anthropic",
      reasoning: true,
      thinkingLevelMap: { max: "max" },
      input: ["text", "image"],
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      contextWindow: 200_000,
      maxTokens: 64_000,
    },
  ]);

  it("prioritizes remote authoritative metadata and always uses provider-level api", () => {
    const model = mapRemoteModelEntry(
      {
        id: "anthropic/claude-sonnet-4-5",
        name: "Gateway Claude 4.5",
        context_length: 1_000_000,
        max_output_tokens: 32_000,
        architecture: { modality: "text+image->text" },
        pricing: { prompt: "0.000004", completion: "0.00002" },
        reasoning: false,
      },
      {
        providerId: "my-gw",
        baseUrl: "https://gw.example.com/v1",
        api: KnownWireApi.OpenAICompletions,
        builtinCatalog,
      },
    );

    expect(model).toEqual({
      id: "anthropic/claude-sonnet-4-5",
      name: "Gateway Claude 4.5",
      api: KnownWireApi.OpenAICompletions,
      provider: "my-gw",
      baseUrl: "https://gw.example.com/v1",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 4, output: 20, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 32_000,
    });
  });

  it("ignores fractional limits < 1, clamps maxTokens to contextWindow, and never copies paid pricing onto :free/-free models", () => {
    const freeModel = mapRemoteModelEntry(
      {
        id: "anthropic/claude-sonnet-4-5:free",
        context_length: 0.5,
        context_window: 32_000,
        max_output_tokens: 0.9,
      },
      {
        providerId: "free-gw",
        baseUrl: "https://free.example.com/v1",
        api: KnownWireApi.OpenAICompletions,
        builtinCatalog,
      },
    );

    // 0.5 ignored -> 32_000 chosen; builtin 64_000 maxTokens clamped to contextWindow 32_000;
    // :free model does NOT copy paid $3/$15 pricing from builtin!
    expect(freeModel.contextWindow).toBe(32_000);
    expect(freeModel.maxTokens).toBe(32_000);
    expect(freeModel.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("enriches minimal remote payloads from Pi built-in catalog", () => {
    const model = mapRemoteModelEntry(
      {
        id: "claude-sonnet-4-5",
        display_name: "Claude Sonnet 4.5 (Proxy)",
      },
      {
        providerId: "proxy-ant",
        baseUrl: "https://proxy.example.com/anthropic",
        api: KnownWireApi.AnthropicMessages,
        builtinCatalog,
      },
    );

    expect(model).toEqual({
      id: "claude-sonnet-4-5",
      name: "Claude Sonnet 4.5 (Proxy)",
      api: KnownWireApi.AnthropicMessages,
      provider: "proxy-ant",
      baseUrl: "https://proxy.example.com/anthropic",
      reasoning: true,
      thinkingLevelMap: { max: "max" },
      input: ["text", "image"],
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      contextWindow: 200_000,
      maxTokens: 64_000,
    });
  });

  it("falls back to safe defaults for unknown models and handles vision capabilities", () => {
    const model = mapRemoteModelEntry(
      {
        id: "brand-new-model",
        capabilities: { vision: true },
      },
      {
        providerId: "custom",
        baseUrl: "https://custom.example.com/v1",
        api: KnownWireApi.OpenAIResponses,
        builtinCatalog,
      },
    );

    expect(model).toEqual({
      id: "brand-new-model",
      name: "brand-new-model",
      api: KnownWireApi.OpenAIResponses,
      provider: "custom",
      baseUrl: "https://custom.example.com/v1",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxTokens: DEFAULT_MAX_TOKENS,
    });

    const textOnly = mapRemoteModelEntry(
      {
        id: "small-text-only",
        canonical_slug: "anthropic/claude-sonnet-4-5",
        context_length: 8192,
        architecture: { modality: "text+audio" },
      },
      {
        providerId: "custom",
        baseUrl: "https://custom.example.com/v1",
        api: KnownWireApi.OpenAICompletions,
        builtinCatalog,
      },
    );
    expect(textOnly.input).toEqual(["text"]);
    expect(textOnly.maxTokens).toBe(8192);

    const imgCap = mapRemoteModelEntry(
      {
        id: "image-cap-model",
        capabilities: { image: true },
      },
      {
        providerId: "custom",
        baseUrl: "https://custom.example.com/v1",
        api: KnownWireApi.OpenAICompletions,
        builtinCatalog,
      },
    );
    expect(imgCap.input).toEqual(["text", "image"]);

    const noVisionCap = mapRemoteModelEntry(
      {
        id: "no-vision-model",
        capabilities: { vision: false },
      },
      {
        providerId: "custom",
        baseUrl: "https://custom.example.com/v1",
        api: KnownWireApi.OpenAICompletions,
        builtinCatalog,
      },
    );
    expect(noVisionCap.input).toEqual(["text"]);
  });

  it("deduplicates model IDs and skips non-chat models", () => {
    const mapped = mapRemoteModels(
      [
        { id: "m1", name: "First" },
        { id: "m1", name: "Duplicate" },
        { id: "e1", type: "embedding" },
        { id: "m2", canonical_id: "claude-sonnet-4-5" },
      ],
      {
        providerId: "custom",
        baseUrl: "https://custom.example.com/v1",
        api: KnownWireApi.OpenAICompletions,
        builtinCatalog,
      },
    );

    expect(mapped.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(mapped[0]?.name).toBe("First");
    expect(mapped[1]?.contextWindow).toBe(200_000);
  });
});
