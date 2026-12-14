import { describe, expect, it } from "vitest";
import { type BuiltinModelSnapshot, createBuiltinCatalogIndex } from "./_builtin-catalog.js";

const SAMPLE_BUILTINS: readonly BuiltinModelSnapshot[] = [
  {
    id: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5 (Anthropic)",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: 200_000,
    maxTokens: 64_000,
  },
  {
    id: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5 (OpenCode Go)",
    provider: "opencode-go",
    baseUrl: "https://opencode.ai/inference/go/anthropic",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 2.5, output: 12, cacheRead: 0.25, cacheWrite: 3 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
  {
    id: "glm-5.3",
    name: "GLM 5.3 (OpenCode Go)",
    provider: "opencode-go",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0.5, output: 1.5, cacheRead: 0.1, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 32_000,
  },
  {
    id: "glm-5.3",
    name: "GLM 5.3 (OpenCode)",
    provider: "opencode",
    baseUrl: "https://opencode.ai/inference/openai/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0.6, output: 1.8, cacheRead: 0.1, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 32_000,
  },
  {
    id: "deepseek/deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.15, output: 0.6, cacheRead: 0.01, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  },
];

describe("createBuiltinCatalogIndex", () => {
  const index = createBuiltinCatalogIndex(SAMPLE_BUILTINS, [
    {
      id: "jev-1.14",
      provider: "opencode-go",
      baseUrl: "https://opencode.ai/inference/go/systemone/v1",
    },
    { id: "decision-models/bison", provider: "baseten", baseUrl: "not-a-valid-url" },
    { id: "root-classifier", provider: "root-only", baseUrl: "https://root.example.com/" },
  ]);

  it("dynamically infers built-in provider from baseUrl host and longest path prefix", () => {
    expect(index.inferProviderFromBaseUrl("https://opencode.ai/inference/go/anthropic")).toBe(
      "opencode-go",
    );
    expect(index.inferProviderFromBaseUrl("https://opencode.ai/inference/go/custom")).toBe(
      "opencode-go",
    );
    expect(index.inferProviderFromBaseUrl("https://opencode.ai/inference/openai/v1")).toBe(
      "opencode",
    );
    expect(index.inferProviderFromBaseUrl("https://us.openrouter.ai/api/v1")).toBe("openrouter");
    expect(index.inferProviderFromBaseUrl("https://api.anthropic.com")).toBe("anthropic");
    expect(index.inferProviderFromBaseUrl("https://opencode.ai/other")).toBeUndefined();
    expect(index.inferProviderFromBaseUrl("https://custom.example.com/v1")).toBeUndefined();
    expect(index.inferProviderFromBaseUrl("not-a-url")).toBeUndefined();
  });

  it("matches exact IDs case-insensitively and prefers matching provider catalog when supplied", () => {
    expect(index.findMatch("CLAUDE-SONNET-4-5")?.name).toBe("Claude Sonnet 4.5 (Anthropic)");
    expect(index.findMatch("claude-sonnet-4-5", [], "opencode-go")?.name).toBe(
      "Claude Sonnet 4.5 (OpenCode Go)",
    );
    // Falls back to global catalog when preferred provider lacks the model
    expect(index.findMatch("deepseek-v4.1-flash", [], "opencode-go")?.id).toBe(
      "deepseek/deepseek-v4.1-flash",
    );
  });

  it("matches vendor-prefixed, routing-suffixed, and dot-versioned aliases", () => {
    expect(index.findMatch("anthropic/claude-sonnet-4-5:free")?.id).toBe("claude-sonnet-4-5");
    expect(index.findMatch("anthropic/claude-sonnet-4.5-20250929")?.id).toBe("claude-sonnet-4-5");
    expect(index.findMatch("opencode-zen/deepseek-v4.1-flash-free")?.id).toBe(
      "deepseek/deepseek-v4.1-flash",
    );
  });

  it("matches via canonical IDs and identifies known non-chat models", () => {
    expect(index.findMatch("my-alias", ["anthropic/claude-sonnet-4-5"])?.id).toBe(
      "claude-sonnet-4-5",
    );
    expect(index.isKnownNonChatModel("jev-1.14", [], "opencode-go")).toBe(true);
    expect(index.isKnownNonChatModel("decision-models/bison")).toBe(true);
    expect(index.isKnownNonChatModel("claude-sonnet-4-5", [], "opencode-go")).toBe(false);
  });

  it("returns undefined for unknown models or empty ids", () => {
    expect(index.findMatch("totally-unknown-model-xyz")).toBeUndefined();
    expect(index.findMatch("   ")).toBeUndefined();
  });
});
