import type { ModelCost, ModelCostTier } from "@earendil-works/pi-ai";
import type {
  RemoteCostField,
  RemoteModelEntry,
  RemoteOpenRouterPricing,
} from "./_remote-models-schema.js";

const ONE_MILLION = 1_000_000;

export const ZERO_MODEL_COST: ModelCost = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

function roundPerMillion(value: number): number {
  return Number(value.toFixed(6));
}

function parseNonNegativeNumber(value: string | number | null | undefined): number | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const parsed = typeof value === "number" ? value : Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return undefined;
  }
  return parsed;
}

function parsePerTokenToPerMillion(
  value: string | number | null | undefined,
  fallback: number,
): number {
  const perToken = parseNonNegativeNumber(value);
  if (perToken === undefined) {
    return fallback;
  }
  return roundPerMillion(perToken * ONE_MILLION);
}

function hasAnyNumericValue(values: readonly (string | number | null | undefined)[]): boolean {
  for (const value of values) {
    if (value === null || value === undefined) {
      continue;
    }
    const parsed = typeof value === "number" ? value : Number.parseFloat(value);
    if (Number.isFinite(parsed)) {
      return true;
    }
  }
  return false;
}

function extractCacheWritePrice(
  write: number | Record<string, number> | null | undefined,
  fallback: number,
): number {
  if (typeof write === "number") {
    return Number.isFinite(write) && write >= 0 ? roundPerMillion(write) : fallback;
  }
  if (write !== null && write !== undefined) {
    const candidates = Object.values(write).filter((v) => Number.isFinite(v) && v >= 0);
    if (candidates.length > 0) {
      return roundPerMillion(Math.min(...candidates));
    }
  }
  return fallback;
}

function parseOpenRouterPricing(pricing: RemoteOpenRouterPricing): ModelCost | undefined {
  const rawPrompt = pricing.prompt ?? pricing.input;
  const rawCompletion = pricing.completion ?? pricing.output;
  const rawCacheRead = pricing.input_cache_read ?? pricing.cache_read;
  const rawCacheWrite = pricing.input_cache_write ?? pricing.cache_write;

  if (!hasAnyNumericValue([rawPrompt, rawCompletion, rawCacheRead, rawCacheWrite])) {
    return undefined;
  }

  const baseInput = parsePerTokenToPerMillion(rawPrompt, 0);
  const baseOutput = parsePerTokenToPerMillion(rawCompletion, 0);
  const baseCacheRead = parsePerTokenToPerMillion(rawCacheRead, 0);
  const baseCacheWrite = parsePerTokenToPerMillion(rawCacheWrite, 0);

  const tiers: ModelCostTier[] = [];
  for (const override of pricing.overrides ?? []) {
    if (
      override.min_prompt_tokens === undefined ||
      !Number.isFinite(override.min_prompt_tokens) ||
      override.min_prompt_tokens < 0 ||
      override.utc_start !== undefined ||
      override.utc_end !== undefined ||
      override.utc_days !== undefined
    ) {
      continue;
    }
    tiers.push({
      inputTokensAbove: override.min_prompt_tokens,
      input: parsePerTokenToPerMillion(override.prompt, baseInput),
      output: parsePerTokenToPerMillion(override.completion, baseOutput),
      cacheRead: parsePerTokenToPerMillion(override.input_cache_read, baseCacheRead),
      cacheWrite: parsePerTokenToPerMillion(override.input_cache_write, baseCacheWrite),
    });
  }

  // Note: intentionally omit `imageOutput` for chat models because Pi's `calculateCost`
  // bills all output tokens at `imageOutput` when image output tokens are not split out.
  return {
    input: baseInput,
    output: baseOutput,
    cacheRead: baseCacheRead,
    cacheWrite: baseCacheWrite,
    ...(tiers.length > 0 ? { tiers } : {}),
  };
}

interface InputTierDelta {
  readonly input?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

function resolveContextThreshold(
  context: { readonly gt?: number | undefined; readonly gte?: number | undefined } | undefined,
): number | undefined {
  if (context === undefined) {
    return undefined;
  }
  if (context.gt !== undefined) {
    return Number.isFinite(context.gt) && context.gt >= 0 ? Math.trunc(context.gt) : undefined;
  }
  if (context.gte !== undefined) {
    // Pi evaluates strict `inputTokens > inputTokensAbove`, so integer `>= N` maps to `> N - 1`.
    if (!Number.isFinite(context.gte) || context.gte < 1) {
      return undefined;
    }
    return Math.trunc(context.gte) - 1;
  }
  return undefined;
}

function parseOpenCodeTextCost(cost: RemoteCostField): ModelCost | undefined {
  const text = cost.text;
  if (text) {
    const rawInput = text.input?.price;
    const rawOutput = text.output?.price;
    const rawCacheRead = text.input?.cache?.read;
    const rawCacheWrite = text.input?.cache?.write;

    if (
      rawInput === undefined &&
      rawOutput === undefined &&
      rawCacheRead === undefined &&
      rawCacheWrite === undefined
    ) {
      return undefined;
    }

    const baseInput = roundPerMillion(parseNonNegativeNumber(rawInput) ?? 0);
    const baseOutput = roundPerMillion(parseNonNegativeNumber(rawOutput) ?? 0);
    const baseCacheRead = roundPerMillion(parseNonNegativeNumber(rawCacheRead) ?? 0);
    const baseCacheWrite = extractCacheWritePrice(rawCacheWrite, 0);

    const inputDeltas = new Map<number, InputTierDelta>();
    const outputDeltas = new Map<number, number>();

    for (const override of text.input?.overrides ?? []) {
      const threshold = resolveContextThreshold(override.when?.context);
      if (threshold === undefined) {
        continue;
      }
      const nextInput = parseNonNegativeNumber(override.price);
      const nextCacheRead = parseNonNegativeNumber(override.cache?.read);
      const hasCacheWrite = override.cache?.write !== undefined && override.cache.write !== null;
      const prev = inputDeltas.get(threshold);
      inputDeltas.set(threshold, {
        ...(prev?.input !== undefined ? { input: prev.input } : {}),
        ...(prev?.cacheRead !== undefined ? { cacheRead: prev.cacheRead } : {}),
        ...(prev?.cacheWrite !== undefined ? { cacheWrite: prev.cacheWrite } : {}),
        ...(nextInput !== undefined ? { input: roundPerMillion(nextInput) } : {}),
        ...(nextCacheRead !== undefined ? { cacheRead: roundPerMillion(nextCacheRead) } : {}),
        ...(hasCacheWrite
          ? { cacheWrite: extractCacheWritePrice(override.cache?.write, baseCacheWrite) }
          : {}),
      });
    }

    for (const override of text.output?.overrides ?? []) {
      const threshold = resolveContextThreshold(override.when?.context);
      if (threshold === undefined) {
        continue;
      }
      const nextOutput = parseNonNegativeNumber(override.price);
      if (nextOutput !== undefined) {
        outputDeltas.set(threshold, roundPerMillion(nextOutput));
      }
    }

    const breakpoints = [...new Set([...inputDeltas.keys(), ...outputDeltas.keys()])].sort(
      (a, b) => a - b,
    );

    // Cumulative sweep: each breakpoint inherits active rates from lower thresholds.
    let runningInput = baseInput;
    let runningOutput = baseOutput;
    let runningCacheRead = baseCacheRead;
    let runningCacheWrite = baseCacheWrite;

    const tiers: ModelCostTier[] = [];
    for (const threshold of breakpoints) {
      const inputDelta = inputDeltas.get(threshold);
      if (inputDelta !== undefined) {
        if (inputDelta.input !== undefined) {
          runningInput = inputDelta.input;
        }
        if (inputDelta.cacheRead !== undefined) {
          runningCacheRead = inputDelta.cacheRead;
        }
        if (inputDelta.cacheWrite !== undefined) {
          runningCacheWrite = inputDelta.cacheWrite;
        }
      }
      const outputDelta = outputDeltas.get(threshold);
      if (outputDelta !== undefined) {
        runningOutput = outputDelta;
      }
      tiers.push({
        inputTokensAbove: threshold,
        input: runningInput,
        output: runningOutput,
        cacheRead: runningCacheRead,
        cacheWrite: runningCacheWrite,
      });
    }

    return {
      input: baseInput,
      output: baseOutput,
      cacheRead: baseCacheRead,
      cacheWrite: baseCacheWrite,
      ...(tiers.length > 0 ? { tiers } : {}),
    };
  }

  const flatInput = parseNonNegativeNumber(cost.input);
  const flatOutput = parseNonNegativeNumber(cost.output);
  const flatCacheRead = parseNonNegativeNumber(cost.cacheRead ?? cost.cache_read);
  const flatCacheWrite = parseNonNegativeNumber(cost.cacheWrite ?? cost.cache_write);

  if (
    flatInput === undefined &&
    flatOutput === undefined &&
    flatCacheRead === undefined &&
    flatCacheWrite === undefined
  ) {
    return undefined;
  }

  return {
    input: roundPerMillion(flatInput ?? 0),
    output: roundPerMillion(flatOutput ?? 0),
    cacheRead: roundPerMillion(flatCacheRead ?? 0),
    cacheWrite: roundPerMillion(flatCacheWrite ?? 0),
  };
}

/**
 * Extract Pi's `ModelCost` ($/1M tokens) from a remote model entry.
 * Returns `undefined` when the remote entry provides no pricing information.
 */
export function extractModelCost(entry: RemoteModelEntry): ModelCost | undefined {
  if (entry.cost) {
    const fromCost = parseOpenCodeTextCost(entry.cost);
    if (fromCost !== undefined) {
      return fromCost;
    }
  }
  if (entry.pricing) {
    return parseOpenRouterPricing(entry.pricing);
  }
  return undefined;
}
