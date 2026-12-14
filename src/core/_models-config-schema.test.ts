import { describe, expect, it } from "vitest";
import { KnownWireApi } from "./_enums.js";
import {
  ModelsConfigParseErrorKind,
  parseModelsConfigJsonc,
  selectEligibleProviders,
} from "./_models-config-schema.js";

describe("parseModelsConfigJsonc", () => {
  it("parses JSONC models.json with comments and trailing commas", () => {
    const result = parseModelsConfigJsonc(`{
      // Custom provider without models array
      "providers": {
        "my-gw": {
          "name": "My Gateway",
          "baseUrl": "https://gw.example.com/v1",
          "api": "openai-completions",
          "headers": { "X-Env": "$TOKEN", },
        },
      },
    }`);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.providers["my-gw"]?.baseUrl).toBe("https://gw.example.com/v1");
    }
  });

  it("rejects models: null with InvalidSchema matching Pi models.schema.json", () => {
    const result = parseModelsConfigJsonc(
      JSON.stringify({
        providers: {
          broken: {
            baseUrl: "https://example.com/v1",
            models: null,
          },
        },
      }),
    );

    expect(result).toEqual({
      ok: false,
      errorKind: ModelsConfigParseErrorKind.InvalidSchema,
    });
  });

  it("returns InvalidJson for syntactically broken input", () => {
    const result = parseModelsConfigJsonc("{ broken json");
    expect(result).toEqual({
      ok: false,
      errorKind: ModelsConfigParseErrorKind.InvalidJson,
    });
  });

  it("returns InvalidSchema when providers map is missing", () => {
    const result = parseModelsConfigJsonc("{}");
    expect(result).toEqual({
      ok: false,
      errorKind: ModelsConfigParseErrorKind.InvalidSchema,
    });
  });
});

describe("selectEligibleProviders", () => {
  const builtins = new Set([
    "openai",
    "anthropic",
    "openrouter",
    "radius",
    "google-ai-ultra",
    "llama.cpp",
  ]);

  it("selects only non-builtin providers with baseUrl and omitted models key", () => {
    const parsed = parseModelsConfigJsonc(
      JSON.stringify({
        providers: {
          // Eligible: omitted models, custom api
          "custom-anthropic": {
            name: "Custom Anthropic",
            baseUrl: " https://proxy.example.com/anthropic ",
            api: "anthropic-messages",
            headers: { "X-App": "pi" },
            authHeader: true,
          },
          // Eligible: omitted models, default api -> openai-completions
          "custom-default": {
            baseUrl: "https://proxy.example.com/v1",
          },
          // Excluded: manual non-empty models array
          "manual-models": {
            baseUrl: "https://manual.example.com/v1",
            models: [{ id: "m1" }],
          },
          // Excluded: manual empty models array
          "empty-models": {
            baseUrl: "https://empty.example.com/v1",
            models: [],
          },
          // Excluded: built-in provider IDs
          openai: {
            baseUrl: "https://mirror.example.com/v1",
          },
          "llama.cpp": {
            baseUrl: "http://127.0.0.1:8080/v1",
          },
          // Excluded: Pi radius oauth provider
          "corp-radius": {
            baseUrl: "https://radius.example.com/v1",
            oauth: "radius",
          },
          // Excluded: missing or blank baseUrl
          "no-url": {
            api: "openai-completions",
          },
          "blank-url": {
            baseUrl: "   ",
          },
        },
      }),
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const selected = selectEligibleProviders(parsed.config, builtins);
    expect(selected).toEqual([
      {
        id: "custom-anthropic",
        name: "Custom Anthropic",
        baseUrl: "https://proxy.example.com/anthropic",
        api: KnownWireApi.AnthropicMessages,
        headers: { "X-App": "pi" },
        authHeader: true,
      },
      {
        id: "custom-default",
        name: "custom-default",
        baseUrl: "https://proxy.example.com/v1",
        api: KnownWireApi.OpenAICompletions,
        authHeader: false,
      },
    ]);
  });
});
