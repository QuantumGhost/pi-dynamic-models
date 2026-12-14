import { describe, expect, it } from "vitest";
import { createBuiltinCatalogIndex } from "./_builtin-catalog.js";
import { FallbackMetadataField, KnownWireApi } from "./_enums.js";
import {
  buildProviderFallbackReport,
  filterReportByModelOverrides,
  formatFallbackDetailsReport,
  formatFallbackFieldDefault,
  formatProviderFallbackWarning,
  parseRefreshCommandArgs,
} from "./_fallbacks.js";
import { mapRemoteModelsWithFallbacks } from "./_mapper.js";
import { parseModelsConfigJsonc, selectEligibleProviders } from "./_models-config-schema.js";

describe("fallback report builder, formatting & arg parsing", () => {
  it("builds deterministic signatures and ignores empty field entries", () => {
    expect(buildProviderFallbackReport("gw", [])).toBeUndefined();
    expect(buildProviderFallbackReport("gw", [{ modelId: "m1", fields: [] }])).toBeUndefined();

    const reportA = buildProviderFallbackReport("gw", [
      { modelId: "m2", fields: [FallbackMetadataField.Input, FallbackMetadataField.ContextWindow] },
      { modelId: "m1", fields: [FallbackMetadataField.Reasoning] },
    ]);
    const reportB = buildProviderFallbackReport("gw", [
      { modelId: "m1", fields: [FallbackMetadataField.Reasoning] },
      {
        modelId: "m2",
        fields: [
          FallbackMetadataField.ContextWindow,
          FallbackMetadataField.Input,
          FallbackMetadataField.Input,
        ],
      },
    ]);

    expect(reportA).toBeDefined();
    expect(reportA?.signature).toBe(reportB?.signature);
    expect(reportA?.signature).toBe("gw|m1:reasoning;m2:contextWindow,input");
  });

  it("aggregates and truncates provider warning at 3 models", () => {
    const single = buildProviderFallbackReport("magpie", [
      { modelId: "model-a", fields: [FallbackMetadataField.ContextWindow] },
    ]);
    expect(single).toBeDefined();
    if (single !== undefined) {
      expect(formatProviderFallbackWarning(single)).toBe(
        "magpie: 1 model fell back to default metadata (model-a). Run /models-refresh --fallbacks for details or set modelOverrides in models.json.",
      );
    }

    const many = buildProviderFallbackReport(
      "magpie",
      Array.from({ length: 24 }, (_, idx) => ({
        modelId: `model-${idx + 1}`,
        fields: [FallbackMetadataField.MaxTokens],
      })),
    );
    expect(many).toBeDefined();
    if (many !== undefined) {
      expect(formatProviderFallbackWarning(many)).toBe(
        "magpie: 24 models fell back to default metadata (model-1, model-2, model-3, and 21 more). Run /models-refresh --fallbacks for details or set modelOverrides in models.json.",
      );
    }
  });

  it("formats default field labels and full per-provider details cleanly", () => {
    expect(formatFallbackFieldDefault(FallbackMetadataField.ContextWindow)).toBe(
      "contextWindow=128000",
    );
    expect(formatFallbackFieldDefault(FallbackMetadataField.MaxTokens)).toBe("maxTokens=16384");
    expect(formatFallbackFieldDefault(FallbackMetadataField.Reasoning)).toBe("reasoning=false");
    expect(formatFallbackFieldDefault(FallbackMetadataField.Input)).toBe('input=["text"]');

    expect(formatFallbackDetailsReport([])).toContain("No models are currently using hardcoded");
    expect(formatFallbackDetailsReport([], ["magpie"])).toBe(
      "No default-metadata fallbacks recorded for: magpie.",
    );

    const report = buildProviderFallbackReport("magpie", [
      {
        modelId: "unknown-1",
        fields: [
          FallbackMetadataField.ContextWindow,
          FallbackMetadataField.MaxTokens,
          FallbackMetadataField.Reasoning,
          FallbackMetadataField.Input,
        ],
      },
    ]);
    expect(report).toBeDefined();
    if (report !== undefined) {
      const text = formatFallbackDetailsReport([report]);
      expect(text).toContain("[magpie] (1 model)");
      expect(text).toContain(
        '  - unknown-1: contextWindow=128000, maxTokens=16384, reasoning=false, input=["text"]',
      );
      expect(text).toContain("modelOverrides");
    }
  });

  it("filters reports cleanly when modelOverrides cover fallen-back fields", () => {
    const report = buildProviderFallbackReport("gw", [
      {
        modelId: "m1",
        fields: [FallbackMetadataField.ContextWindow, FallbackMetadataField.MaxTokens],
      },
      { modelId: "m2", fields: [FallbackMetadataField.Reasoning] },
    ]);
    expect(report).toBeDefined();
    if (report === undefined) return;

    expect(filterReportByModelOverrides(report, undefined)).toBe(report);

    const partial = filterReportByModelOverrides(report, {
      m1: [FallbackMetadataField.ContextWindow],
      m2: [FallbackMetadataField.Reasoning],
    });
    expect(partial?.models).toEqual([{ modelId: "m1", fields: [FallbackMetadataField.MaxTokens] }]);

    const cleared = filterReportByModelOverrides(report, {
      m1: [FallbackMetadataField.ContextWindow, FallbackMetadataField.MaxTokens],
      m2: [FallbackMetadataField.Reasoning],
    });
    expect(cleared).toBeUndefined();
  });

  it("parses /models-refresh args with and without --fallbacks flag", () => {
    expect(parseRefreshCommandArgs("")).toEqual({ showFallbacks: false, providerIds: [] });
    expect(parseRefreshCommandArgs("--fallbacks")).toEqual({
      showFallbacks: true,
      providerIds: [],
    });
    expect(parseRefreshCommandArgs("--fallbacks magpie")).toEqual({
      showFallbacks: true,
      providerIds: ["magpie"],
    });
    expect(parseRefreshCommandArgs("magpie, gw-2 --fallbacks magpie")).toEqual({
      showFallbacks: true,
      providerIds: ["magpie", "gw-2"],
    });
  });
});

describe("mapRemoteModelsWithFallbacks & models.json modelOverrides", () => {
  const builtinCatalog = createBuiltinCatalogIndex([
    {
      id: "claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      provider: "anthropic",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      contextWindow: 200_000,
      maxTokens: 64_000,
    },
  ]);

  it("tracks all 4 default-fallback fields, never warns on missing cost, and suppresses warnings on builtin match or modelOverrides", () => {
    const parsedConfig = parseModelsConfigJsonc(
      JSON.stringify({
        providers: {
          gw: {
            baseUrl: "https://gw.example.com/v1",
            modelOverrides: {
              "overridden-model": {
                contextWindow: 65_536,
                maxTokens: 8_192,
                reasoning: true,
                input: ["text", "image"],
              },
              "partially-overridden": {
                contextWindow: 32_768,
              },
            },
          },
        },
      }),
    );
    expect(parsedConfig.ok).toBe(true);
    if (!parsedConfig.ok) return;

    const [eligible] = selectEligibleProviders(parsedConfig.config, new Set());
    expect(eligible?.overriddenFieldsByModel).toEqual({
      "overridden-model": [
        FallbackMetadataField.ContextWindow,
        FallbackMetadataField.MaxTokens,
        FallbackMetadataField.Reasoning,
        FallbackMetadataField.Input,
      ],
      "partially-overridden": [FallbackMetadataField.ContextWindow],
    });

    const result = mapRemoteModelsWithFallbacks(
      [
        // 1. Complete remote metadata except missing cost -> ZERO fallback warning!
        {
          id: "complete-no-cost",
          context_length: 100_000,
          max_output_tokens: 16_000,
          reasoning: false,
          modalities: { input: ["text"], output: ["text"] },
        },
        // 2. Minimal remote entry matching Pi built-in catalog -> ZERO fallback warning!
        {
          id: "claude-sonnet-4-5",
        },
        // 3. Minimal unknown model fully covered by modelOverrides -> ZERO fallback warning!
        {
          id: "overridden-model",
        },
        // 4. Minimal unknown model partially covered by modelOverrides -> warns only on remaining 3 fields!
        {
          id: "partially-overridden",
        },
        // 5. Completely unknown minimal model -> warns on all 4 fields!
        {
          id: "unknown-minimal",
        },
      ],
      {
        providerId: "gw",
        baseUrl: "https://gw.example.com/v1",
        api: KnownWireApi.OpenAICompletions,
        builtinCatalog,
        ...(eligible?.overriddenFieldsByModel !== undefined
          ? { overriddenFieldsByModel: eligible.overriddenFieldsByModel }
          : {}),
      },
    );

    expect(result.models).toHaveLength(5);
    expect(result.fallbackReport?.models).toEqual([
      {
        modelId: "partially-overridden",
        fields: [
          FallbackMetadataField.MaxTokens,
          FallbackMetadataField.Reasoning,
          FallbackMetadataField.Input,
        ],
      },
      {
        modelId: "unknown-minimal",
        fields: [
          FallbackMetadataField.ContextWindow,
          FallbackMetadataField.MaxTokens,
          FallbackMetadataField.Reasoning,
          FallbackMetadataField.Input,
        ],
      },
    ]);
  });
});
