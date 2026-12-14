import { type Api, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { KnownWireApi } from "./_enums.js";
import { deriveThinkingCapabilities } from "./_thinking.js";

function makeModelWithThinking(derived: ReturnType<typeof deriveThinkingCapabilities>): Model<Api> {
  return {
    id: "thinking-test",
    name: "Thinking Test",
    api: KnownWireApi.OpenAICompletions,
    provider: "custom",
    baseUrl: "https://example.com/v1",
    reasoning: derived.reasoning ?? false,
    ...(derived.thinkingLevelMap !== undefined
      ? { thinkingLevelMap: derived.thinkingLevelMap }
      : {}),
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
  };
}

describe("deriveThinkingCapabilities", () => {
  it("maps OpenRouter mandatory reasoning object with supported_efforts and excludes 'off' in Pi", () => {
    const derived = deriveThinkingCapabilities({
      id: "openai/gpt-6.3-astra",
      reasoning: {
        mandatory: true,
        default_enabled: true,
        supported_efforts: ["max", "xhigh", "high", "medium", "low"],
      },
      supported_parameters: ["reasoning", "reasoning_effort"],
    });

    expect(derived).toEqual({
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
        max: "max",
      },
    });

    const supported = getSupportedThinkingLevels(makeModelWithThinking(derived));
    expect(supported).not.toContain("off");
    expect(supported).toContain("low");
    expect(supported).toContain("max");
  });

  it("preserves mandatory: true as { off: null } even when no effort list is supplied", () => {
    const derived = deriveThinkingCapabilities({
      id: "mandatory-no-efforts",
      reasoning: { mandatory: true },
    });

    expect(derived).toEqual({
      reasoning: true,
      thinkingLevelMap: { off: null },
    });

    const supported = getSupportedThinkingLevels(makeModelWithThinking(derived));
    expect(supported).not.toContain("off");
  });

  it("preserves declared off wire tokens ('off' vs 'none') instead of rewriting them", () => {
    const withNone = deriveThinkingCapabilities({
      id: "opencode-zen/nemotron-3.5-super-vl-free",
      reasoning: true,
      reasoning_levels: ["none", "minimal", "low", "medium", "high", "xhigh"],
      supported_reasoning_levels: [{ effort: "low" }, { effort: "unknown-level" }],
    });
    expect(withNone.thinkingLevelMap?.off).toBe("none");

    const withOff = deriveThinkingCapabilities({
      id: "gateway/off-wire",
      reasoning: true,
      reasoning_levels: ["off", "low"],
      supported_reasoning_levels: ["high"],
    });
    expect(withOff.thinkingLevelMap?.off).toBe("off");
    expect(getSupportedThinkingLevels(makeModelWithThinking(withOff))).toEqual([
      "off",
      "low",
      "high",
    ]);
  });

  it("never lets residual effort lists override explicit supported: false or reasoning: false", () => {
    expect(
      deriveThinkingCapabilities({
        id: "disabled-with-stray-levels",
        capabilities: {
          reasoning: { supported: false, effort: ["low", "high"] },
        },
        reasoning_levels: ["low", "high"],
      }),
    ).toEqual({ reasoning: false });

    expect(
      deriveThinkingCapabilities({
        id: "explicit-false-with-levels",
        reasoning: false,
        reasoning_levels: ["medium"],
      }),
    ).toEqual({ reasoning: false });
  });

  it("maps OpenCode Go capabilities.reasoning with toggle: true without hiding off", () => {
    const derived = deriveThinkingCapabilities({
      id: "oc-model",
      capabilities: {
        reasoning: {
          supported: true,
          toggle: true,
          effort: ["low", "high", "max"],
        },
      },
    });

    expect(derived).toEqual({
      reasoning: true,
      thinkingLevelMap: {
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: "max",
      },
    });
    expect(getSupportedThinkingLevels(makeModelWithThinking(derived))).toContain("off");
  });

  it("detects reasoning via supported_parameters alone and explicit non-reasoning", () => {
    expect(
      deriveThinkingCapabilities({
        id: "param-reasoning",
        supported_parameters: ["tools", "include_reasoning"],
      }),
    ).toEqual({ reasoning: true });

    expect(
      deriveThinkingCapabilities({
        id: "no-reasoning-params",
        supported_parameters: ["tools", "temperature"],
      }),
    ).toEqual({ reasoning: false });
  });

  it("returns empty object when remote entry gives no reasoning signals", () => {
    expect(deriveThinkingCapabilities({ id: "minimal-anthropic-model" })).toEqual({});
  });
});
