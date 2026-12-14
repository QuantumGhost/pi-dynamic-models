import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { getBuiltinCatalogIndex } from "../src/adapters/index.js";
import {
  KnownWireApi,
  mapRemoteModels,
  parseRemoteModelsJson,
  RemoteModelsResponseSchema,
} from "../src/core/index.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

const FixtureEnvelopeSchema = z.object({
  provider: z.string().min(1),
  request: z.object({
    method: z.string(),
    url: z.string(),
    headers: z.record(z.string(), z.string()),
  }),
  response: z.object({
    status: z.number(),
    headers: z.record(z.string(), z.string()),
    body: RemoteModelsResponseSchema,
  }),
});

function loadFixture(filename: string) {
  const raw = readFileSync(path.join(FIXTURES_DIR, filename), "utf8");
  return FixtureEnvelopeSchema.parse(JSON.parse(raw));
}

describe("Sanitized real API fixtures", () => {
  const builtinCatalog = getBuiltinCatalogIndex();

  it("parses and maps real OpenRouter /api/v1/models fixture without imageOutput on chat models", () => {
    const fixture = loadFixture("openrouter-models.json");
    const parsed = parseRemoteModelsJson(JSON.stringify(fixture.response.body));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const models = mapRemoteModels(parsed.entries, {
      providerId: "custom-openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
      api: KnownWireApi.OpenAICompletions,
      builtinCatalog,
    });

    // Batch-only entry should be filtered out
    expect(models.some((m) => m.id.endsWith(":batch"))).toBe(false);
    expect(models.length).toBeGreaterThanOrEqual(10);

    // No chat model should carry imageOutput pricing
    for (const model of models) {
      expect(model.cost.imageOutput).toBeUndefined();
    }

    // Flagship reasoning model with prompt-length cost tiers & mandatory reasoning efforts
    const astra = models.find((m) => m.id === "openai/gpt-6.3-astra");
    expect(astra).toBeDefined();
    expect(astra?.api).toBe(KnownWireApi.OpenAICompletions);
    expect(astra?.contextWindow).toBe(1_050_000);
    expect(astra?.maxTokens).toBe(128_000);
    expect(astra?.input).toEqual(["text", "image"]);
    expect(astra?.reasoning).toBe(true);
    expect(astra?.thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    });
    expect(astra?.cost).toEqual({
      input: 8,
      output: 40,
      cacheRead: 0.4,
      cacheWrite: 10,
      tiers: [
        {
          inputTokensAbove: 272_000,
          input: 16,
          output: 60,
          cacheRead: 0.8,
          cacheWrite: 20,
        },
      ],
    });

    // openrouter/auto has -1 sentinel pricing which must clamp to 0
    const auto = models.find((m) => m.id === "openrouter/auto");
    expect(auto).toBeDefined();
    expect(auto?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("parses and maps real OpenCode Go OpenAI /v1/models fixture", () => {
    const fixture = loadFixture("opencode-go-openai-models.json");
    const parsed = parseRemoteModelsJson(JSON.stringify(fixture.response.body));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const models = mapRemoteModels(parsed.entries, {
      providerId: "custom-opencode-go",
      baseUrl: "https://opencode.ai/inference/go/openai/v1",
      api: KnownWireApi.OpenAICompletions,
      builtinCatalog,
    });

    // 3 decision + 3 embedding models filtered out from 37 -> 31 chat models
    expect(parsed.entries.length).toBe(37);
    expect(models).toHaveLength(31);

    const excludedIds = [
      "jev-1.14",
      "gemini-decision-1",
      "gpt-6-luna-decision",
      "text-embedding-3-small",
      "qwen3-embedding-8b",
      "gemini-embedding-2",
    ];
    for (const id of excludedIds) {
      expect(models.some((m) => m.id === id)).toBe(false);
    }

    // MIME image modalities, limit.context/output, $/1M cost.text, capabilities.reasoning
    const deepseek = models.find((m) => m.id === "deepseek-v4.1-flash");
    expect(deepseek).toBeDefined();
    expect(deepseek?.name).toBe("DeepSeek V4.1 Flash 1017");
    expect(deepseek?.api).toBe(KnownWireApi.OpenAICompletions);
    expect(deepseek?.contextWindow).toBe(1_000_000);
    expect(deepseek?.maxTokens).toBe(384_000);
    expect(deepseek?.input).toEqual(["text", "image"]);
    expect(deepseek?.reasoning).toBe(true);
    expect(deepseek?.thinkingLevelMap).toEqual({
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: "max",
    });
    expect(deepseek?.cost).toEqual({
      input: 0.15,
      output: 0.6,
      cacheRead: 0.003,
      cacheWrite: 0,
    });

    // At least one model should have tiered context pricing parsed from cost.text.*.overrides
    const tiered = models.find((m) => (m.cost.tiers?.length ?? 0) > 0);
    expect(tiered).toBeDefined();
    expect(tiered?.cost.tiers?.[0]?.inputTokensAbove).toBeGreaterThan(0);
  });

  it("parses and maps real OpenCode Go Anthropic /v1/models fixture and excludes decision & embedding models", () => {
    const fixture = loadFixture("opencode-go-anthropic-models.json");
    const parsed = parseRemoteModelsJson(JSON.stringify(fixture.response.body));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const models = mapRemoteModels(parsed.entries, {
      providerId: "custom-opencode-anthropic",
      baseUrl: "https://opencode.ai/inference/go/anthropic",
      api: KnownWireApi.AnthropicMessages,
      builtinCatalog,
    });

    // Exactly the 3 decision + 3 embedding entries must be excluded (37 - 6 = 31)
    expect(parsed.entries).toHaveLength(37);
    expect(models).toHaveLength(31);

    const excludedNonChatIds = [
      "jev-1.14",
      "gemini-decision-1",
      "gpt-6-luna-decision",
      "text-embedding-3-small",
      "qwen3-embedding-8b",
      "gemini-embedding-2",
    ];
    for (const id of excludedNonChatIds) {
      expect(models.some((m) => m.id === id)).toBe(false);
    }

    for (const model of models) {
      expect(model.api).toBe(KnownWireApi.AnthropicMessages);
      expect(model.contextWindow).toBeGreaterThan(0);
      expect(model.maxTokens).toBeGreaterThan(0);
      expect(model.maxTokens).toBeLessThanOrEqual(model.contextWindow);
    }

    // Minimal Anthropic response preserves display_name
    const first = models.find((m) => m.id === "deepseek-v4.1-flash");
    expect(first?.name).toBe("DeepSeek V4.1 Flash 1017");
  });

  it("parses and maps real Magpie /v1/models fixture", () => {
    const fixture = loadFixture("magpie-models.json");
    const parsed = parseRemoteModelsJson(JSON.stringify(fixture.response.body));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(fixture.response.headers["etag"]).toBeDefined();

    const models = mapRemoteModels(parsed.entries, {
      providerId: "magpie",
      baseUrl: "https://magpie.example.com/v1",
      api: KnownWireApi.OpenAICompletions,
      builtinCatalog,
    });

    expect(models).toHaveLength(10);

    const bigPickle = models.find((m) => m.id === "opencode-zen/big-pickle");
    expect(bigPickle).toBeDefined();
    expect(bigPickle?.name).toBe("Big Pickle");
    expect(bigPickle?.contextWindow).toBe(160_000);
    expect(bigPickle?.maxTokens).toBe(32_000);
    expect(bigPickle?.input).toEqual(["text"]);
    expect(bigPickle?.reasoning).toBe(true);

    const nemotron = models.find((m) => m.id === "opencode-zen/nemotron-3.5-super-vl-free");
    expect(nemotron).toBeDefined();
    expect(nemotron?.contextWindow).toBe(1_048_576);
    expect(nemotron?.maxTokens).toBe(131_072);
    expect(nemotron?.input).toEqual(["text", "image"]);
    expect(nemotron?.thinkingLevelMap).toEqual({
      off: "none",
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: null,
    });

    const deepseekFree = models.find((m) => m.id === "opencode-zen/deepseek-v4.1-flash-free");
    expect(deepseekFree?.thinkingLevelMap).toEqual({
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: "max",
    });
  });
});
