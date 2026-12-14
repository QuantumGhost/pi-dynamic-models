import { describe, expect, it } from "vitest";
import { createBuiltinCatalogIndex } from "./_builtin-catalog.js";
import { FallbackMetadataField, KnownWireApi } from "./_enums.js";
import {
  buildProviderFallbackReport,
  deriveFallbackReportWithOverrides,
  formatFallbackDetailsReport,
  formatFallbackFieldDefault,
  formatProviderFallbackWarning,
  parseRefreshCommandArgs,
  sanitizeDisplayToken,
} from "./_fallbacks.js";
import { mapRemoteModelsWithFallbacks } from "./_mapper.js";
import {
  ModelsConfigParseErrorKind,
  parseModelsConfigJsonc,
  selectEligibleProviders,
} from "./_models-config-schema.js";

describe("fallback report builder, sanitization, formatting & arg parsing", () => {
  it("builds deterministic, collision-free JSON signatures and ignores empty field entries", () => {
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

    // Delimiter characters inside model IDs must not cause signature collisions
    const delimA = buildProviderFallbackReport("gw", [
      { modelId: "a:input;b", fields: [FallbackMetadataField.Reasoning] },
    ]);
    const delimB = buildProviderFallbackReport("gw", [
      { modelId: "a", fields: [FallbackMetadataField.Input] },
      { modelId: "b", fields: [FallbackMetadataField.Reasoning] },
    ]);
    expect(delimA?.signature).not.toBe(delimB?.signature);
  });

  it("strips ANSI CSI/OSC escape sequences and ASCII control chars and truncates long display tokens", () => {
    expect(sanitizeDisplayToken("\u001b[31mred-model\u001b[0m\n\t\r")).toBe("red-model");
    expect(sanitizeDisplayToken("\u001b]0;evil-title\u0007safe-id")).toBe("safe-id");
    expect(sanitizeDisplayToken("\u001b]8;;https://evil\u001b\\link-id\u001b]8;;\u001b\\")).toBe(
      "link-id",
    );
    expect(sanitizeDisplayToken("\u001bXclean\u007f")).toBe("Xclean");
    expect(sanitizeDisplayToken("\u0000\u0007\n")).toBe("<unnamed>");
    const longId = "a".repeat(120);
    const truncated = sanitizeDisplayToken(longId, 20);
    expect(truncated).toBe(`${"a".repeat(17)}...`);
    expect(truncated).toHaveLength(20);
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

  it("formats default field labels including clamped maxTokens, unobserved providers, and full details", () => {
    expect(formatFallbackFieldDefault(FallbackMetadataField.ContextWindow)).toBe(
      "contextWindow=128000",
    );
    expect(formatFallbackFieldDefault(FallbackMetadataField.MaxTokens)).toBe("maxTokens=16384");
    expect(formatFallbackFieldDefault(FallbackMetadataField.MaxTokens, 4096)).toBe(
      "maxTokens=4096 (default 16384 clamped)",
    );
    expect(formatFallbackFieldDefault(FallbackMetadataField.Reasoning)).toBe("reasoning=false");
    expect(formatFallbackFieldDefault(FallbackMetadataField.Input)).toBe('input=["text"]');

    expect(formatFallbackDetailsReport([])).toContain("No models are currently using hardcoded");
    expect(formatFallbackDetailsReport([], { requestedProviderIds: ["magpie"] })).toBe(
      "No default-metadata fallbacks recorded for: magpie.",
    );
    expect(formatFallbackDetailsReport([], { unobservedProviderIds: ["magpie"] })).toContain(
      "No live /v1/models response has been observed yet in this session for: magpie",
    );

    const report = buildProviderFallbackReport("magpie", [
      {
        modelId: "small-ctx-model",
        fields: [FallbackMetadataField.MaxTokens, FallbackMetadataField.Reasoning],
        effectiveMaxTokens: 4096,
      },
    ]);
    expect(report).toBeDefined();
    if (report !== undefined) {
      const text = formatFallbackDetailsReport([report], { unobservedProviderIds: ["other-gw"] });
      expect(text).toContain("[magpie] (1 model)");
      expect(text).toContain(
        "  - small-ctx-model: maxTokens=4096 (default 16384 clamped), reasoning=false",
      );
      expect(text).toContain("no live /v1/models response observed yet this session for: other-gw");
      expect(text).toContain("modelOverrides");
    }
  });

  it("non-destructively derives visible reports from raw fallbacks and Map overrides (prototype-safe)", () => {
    const rawFallbacks = [
      {
        modelId: "constructor",
        fields: [FallbackMetadataField.ContextWindow, FallbackMetadataField.MaxTokens],
        effectiveMaxTokens: 8192,
      },
      { modelId: "toString", fields: [FallbackMetadataField.Reasoning] },
    ] as const;

    // Empty overrides map never hits Object.prototype properties for constructor / toString
    const initial = deriveFallbackReportWithOverrides("gw", rawFallbacks, new Map());
    expect(initial?.models).toHaveLength(2);

    const partial = deriveFallbackReportWithOverrides(
      "gw",
      rawFallbacks,
      new Map([
        ["constructor", [FallbackMetadataField.ContextWindow]],
        ["toString", [FallbackMetadataField.Reasoning]],
      ]),
    );
    expect(partial?.models).toEqual([
      {
        modelId: "constructor",
        fields: [FallbackMetadataField.MaxTokens],
        effectiveMaxTokens: 8192,
      },
    ]);

    const cleared = deriveFallbackReportWithOverrides(
      "gw",
      rawFallbacks,
      new Map([
        ["constructor", [FallbackMetadataField.ContextWindow, FallbackMetadataField.MaxTokens]],
        ["toString", [FallbackMetadataField.Reasoning]],
      ]),
    );
    expect(cleared).toBeUndefined();

    // Re-deriving with empty map after clearing restores the original fallbacks
    const restored = deriveFallbackReportWithOverrides("gw", rawFallbacks, undefined);
    expect(restored?.models).toHaveLength(2);
  });

  it("parses /models-refresh args and rejects unknown --* flags separately", () => {
    expect(parseRefreshCommandArgs("")).toEqual({
      showFallbacks: false,
      providerIds: [],
      unknownFlags: [],
    });
    expect(parseRefreshCommandArgs("--fallbacks")).toEqual({
      showFallbacks: true,
      providerIds: [],
      unknownFlags: [],
    });
    expect(parseRefreshCommandArgs("--fallbacks magpie")).toEqual({
      showFallbacks: true,
      providerIds: ["magpie"],
      unknownFlags: [],
    });
    expect(parseRefreshCommandArgs("magpie --fallback --bogus --fallback")).toEqual({
      showFallbacks: false,
      providerIds: ["magpie"],
      unknownFlags: ["--fallback", "--bogus"],
    });
  });
});

describe("mapRemoteModelsWithFallbacks & Pi-aligned modelOverrides schema", () => {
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

  it("validates modelOverrides fields per Pi schema (rejecting non-positive limits & unknown input modalities)", () => {
    expect(
      parseModelsConfigJsonc(
        JSON.stringify({
          providers: {
            gw: {
              baseUrl: "https://gw.example.com/v1",
              modelOverrides: { m1: { contextWindow: 0 } },
            },
          },
        }),
      ),
    ).toEqual({ ok: false, errorKind: ModelsConfigParseErrorKind.InvalidSchema });

    expect(
      parseModelsConfigJsonc(
        JSON.stringify({
          providers: {
            gw: {
              baseUrl: "https://gw.example.com/v1",
              modelOverrides: { m1: { input: ["audio"] } },
            },
          },
        }),
      ),
    ).toEqual({ ok: false, errorKind: ModelsConfigParseErrorKind.InvalidSchema });
  });

  it("tracks all 4 default-fallback fields, clamped maxTokens, empty modality fallback, and prototype model IDs", () => {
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
    expect(eligible?.overriddenFieldsByModel?.get("overridden-model")).toEqual([
      FallbackMetadataField.ContextWindow,
      FallbackMetadataField.MaxTokens,
      FallbackMetadataField.Reasoning,
      FallbackMetadataField.Input,
    ]);

    const result = mapRemoteModelsWithFallbacks(
      [
        // 1. Complete metadata with empty architecture.input_modalities falling back to modalities.input; missing cost -> ZERO warning!
        {
          id: "complete-no-cost",
          context_length: 100_000,
          max_output_tokens: 16_000,
          reasoning: false,
          architecture: { input_modalities: [] },
          modalities: { input: ["text", "image"], output: ["text"] },
        },
        // 2. Minimal remote entry matching Pi built-in catalog -> ZERO warning!
        { id: "claude-sonnet-4-5" },
        // 3. Minimal unknown model fully covered by modelOverrides -> ZERO visible warning (still retained in rawFallbacks)!
        { id: "overridden-model" },
        // 4. Small context window without max_output_tokens -> clamped maxTokens=4096 recorded!
        {
          id: "small-window",
          context_length: 4096,
          reasoning: false,
          modalities: { input: ["text"], output: ["text"] },
        },
        // 5. Prototype property name as model ID -> handled safely without TypeError!
        { id: "constructor" },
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

    expect(result.models.find((m) => m.id === "complete-no-cost")?.input).toEqual([
      "text",
      "image",
    ]);
    // rawFallbacks preserves overridden-model non-destructively
    expect(result.rawFallbacks.map((r) => r.modelId)).toEqual([
      "overridden-model",
      "small-window",
      "constructor",
    ]);
    expect(result.fallbackReport?.models).toEqual([
      {
        modelId: "small-window",
        fields: [FallbackMetadataField.MaxTokens],
        effectiveMaxTokens: 4096,
      },
      {
        modelId: "constructor",
        fields: [
          FallbackMetadataField.ContextWindow,
          FallbackMetadataField.MaxTokens,
          FallbackMetadataField.Reasoning,
          FallbackMetadataField.Input,
        ],
        effectiveMaxTokens: 16_384,
      },
    ]);
  });
});
