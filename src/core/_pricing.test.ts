import { type Api, calculateCost, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { KnownWireApi } from "./_enums.js";
import { extractModelCost } from "./_pricing.js";
import type { RemoteModelEntry } from "./_remote-models-schema.js";

describe("extractModelCost", () => {
  it("converts OpenRouter $/token pricing and prompt-length tiers to $/1M tokens and omits imageOutput for chat", () => {
    const entry: RemoteModelEntry = {
      id: "google/gemini-nano-banana-3",
      pricing: {
        prompt: "0.000008",
        completion: "0.00004",
        input_cache_read: "0.0000004",
        input_cache_write: "0.00001",
        image_output: "0.00012",
        overrides: [
          {
            min_prompt_tokens: 272000,
            prompt: "0.000016",
            completion: "0.00006",
            input_cache_read: "0.0000008",
            input_cache_write: "0.00002",
          },
          {
            min_prompt_tokens: 100000,
            utc_start: 100,
            prompt: "0.000099",
          },
        ],
      },
    };

    const cost = extractModelCost(entry);
    expect(cost).toEqual({
      input: 8,
      output: 40,
      cacheRead: 0.4,
      cacheWrite: 10,
      tiers: [
        {
          inputTokensAbove: 272000,
          input: 16,
          output: 60,
          cacheRead: 0.8,
          cacheWrite: 20,
        },
      ],
    });
    expect(cost?.imageOutput).toBeUndefined();
  });

  it("clamps negative sentinel pricing (such as openrouter/auto -1) to 0", () => {
    const entry: RemoteModelEntry = {
      id: "openrouter/auto",
      pricing: {
        prompt: "-1",
        completion: "-1",
      },
    };

    expect(extractModelCost(entry)).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  it("merges independent OpenCode Go input/output overrides cumulatively and maps gte: N to N - 1 (verified with Pi calculateCost)", () => {
    const entry: RemoteModelEntry = {
      id: "deepseek-tiered",
      cost: {
        text: {
          input: {
            price: 1,
            cache: {
              read: 0.1,
              write: { "30m": 1.25, "12h": 2.5 },
            },
            overrides: [
              {
                when: { context: { gt: 200_000 } },
                price: 2,
                cache: { read: 0.2, write: { "30m": 2.5, "12h": 5 } },
              },
              {
                when: { context: { gt: -1 } },
                price: 99,
              },
            ],
          },
          output: {
            price: 4,
            overrides: [
              {
                when: { context: { gte: 500_000 } },
                price: 8,
              },
            ],
          },
        },
      },
    };

    const cost = extractModelCost(entry);
    expect(cost).toEqual({
      input: 1,
      output: 4,
      cacheRead: 0.1,
      cacheWrite: 1.25,
      tiers: [
        {
          inputTokensAbove: 200_000,
          input: 2,
          output: 4,
          cacheRead: 0.2,
          cacheWrite: 2.5,
        },
        {
          // gte: 500_000 -> inputTokensAbove: 499_999, while retaining active input/cache rates from >200k!
          inputTokensAbove: 499_999,
          input: 2,
          output: 8,
          cacheRead: 0.2,
          cacheWrite: 2.5,
        },
      ],
    });

    if (cost === undefined) return;
    const model: Model<Api> = {
      id: "deepseek-tiered",
      name: "DeepSeek Tiered",
      api: KnownWireApi.OpenAICompletions,
      provider: "custom",
      baseUrl: "https://example.com/v1",
      reasoning: false,
      input: ["text"],
      cost,
      contextWindow: 1_000_000,
      maxTokens: 32_000,
    };

    // At exactly 200_000 input tokens: base rates apply (gt: 200_000 not triggered)
    const at200k = {
      input: 200_000,
      output: 100_000,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 300_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    calculateCost(model, at200k);
    expect(at200k.cost.input).toBeCloseTo(0.2, 6);
    expect(at200k.cost.output).toBeCloseTo(0.4, 6);

    // At 499_999 input tokens: >200k input rate (2) applies, base output rate (4) applies
    const at499999 = {
      input: 499_999,
      output: 100_000,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 599_999,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    calculateCost(model, at499999);
    expect(at499999.cost.input).toBeCloseTo(0.999998, 6);
    expect(at499999.cost.output).toBeCloseTo(0.4, 6);

    // At exactly 500_000 input tokens: gte: 500_000 triggers output rate (8) AND keeps input rate (2)!
    const at500k = {
      input: 500_000,
      output: 100_000,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 600_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    calculateCost(model, at500k);
    expect(at500k.cost.input).toBeCloseTo(1.0, 6);
    expect(at500k.cost.output).toBeCloseTo(0.8, 6);
  });

  it("extracts flat cost object and numeric cache write", () => {
    expect(
      extractModelCost({
        id: "flat-model",
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      }),
    ).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    });

    expect(
      extractModelCost({
        id: "numeric-cache-write",
        cost: {
          text: { input: { price: 1, cache: { read: 0.1, write: 1.25 } }, output: { price: 2 } },
        },
      }),
    ).toEqual({
      input: 1,
      output: 2,
      cacheRead: 0.1,
      cacheWrite: 1.25,
    });
  });

  it("returns undefined when neither pricing nor cost has valid numeric entries and ignores invalid override thresholds", () => {
    expect(extractModelCost({ id: "no-cost" })).toBeUndefined();
    expect(extractModelCost({ id: "empty-pricing", pricing: {} })).toBeUndefined();
    expect(extractModelCost({ id: "empty-cost", cost: { text: {} } })).toBeUndefined();
    expect(extractModelCost({ id: "empty-flat", cost: {} })).toBeUndefined();

    expect(
      extractModelCost({
        id: "edge-overrides",
        cost: {
          text: {
            input: {
              price: 1,
              cache: { read: 0.1, write: {} },
              overrides: [
                { when: {}, price: 5 },
                { when: { context: {} }, price: 6 },
                { when: { context: { gte: 0 } }, price: 7 },
                { when: { context: { gt: 1000 } }, price: 2 },
                { when: { context: { gt: 1000 } }, cache: { read: 0.2, write: -1 } },
              ],
            },
            output: {
              price: 2,
              overrides: [{ when: { context: { gte: 0 } }, price: 9 }],
            },
          },
        },
      }),
    ).toEqual({
      input: 1,
      output: 2,
      cacheRead: 0.1,
      cacheWrite: 0,
      tiers: [
        {
          inputTokensAbove: 1000,
          input: 2,
          output: 2,
          cacheRead: 0.2,
          cacheWrite: 0,
        },
      ],
    });
  });
});
