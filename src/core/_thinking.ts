import type { ThinkingLevelMap } from "@earendil-works/pi-ai";
import { ACTIVE_THINKING_EFFORTS, ThinkingEffort } from "./_enums.js";
import type { RemoteModelEntry, RemoteReasoningField } from "./_remote-models-schema.js";

const REASONING_PARAMETER_NAMES: ReadonlySet<string> = new Set([
  "reasoning",
  "reasoning_effort",
  "include_reasoning",
]);

const EFFORT_LOOKUP: ReadonlyMap<string, ThinkingEffort> = new Map([
  ["none", ThinkingEffort.Off],
  ["off", ThinkingEffort.Off],
  ["minimal", ThinkingEffort.Minimal],
  ["low", ThinkingEffort.Low],
  ["medium", ThinkingEffort.Medium],
  ["high", ThinkingEffort.High],
  ["xhigh", ThinkingEffort.XHigh],
  ["max", ThinkingEffort.Max],
]);

export interface DerivedThinking {
  readonly reasoning?: boolean;
  readonly thinkingLevelMap?: ThinkingLevelMap;
}

function normalizeEffortTokens(rawTokens: readonly string[]): {
  readonly active: ReadonlySet<ThinkingEffort>;
  readonly explicitOffWireValue?: string;
} {
  const active = new Set<ThinkingEffort>();
  let explicitOffWireValue: string | undefined;

  for (const raw of rawTokens) {
    const lower = raw.trim().toLowerCase();
    const mapped = EFFORT_LOOKUP.get(lower);
    if (mapped === undefined) {
      continue;
    }
    if (mapped === ThinkingEffort.Off) {
      // Preserve the gateway's declared wire token ("off" vs "none") rather than rewriting it.
      if (explicitOffWireValue === undefined) {
        explicitOffWireValue = lower;
      }
    } else {
      active.add(mapped);
    }
  }

  return {
    active,
    ...(explicitOffWireValue !== undefined ? { explicitOffWireValue } : {}),
  };
}

function buildThinkingLevelMap(
  rawTokens: readonly string[],
  mandatory: boolean,
  toggleable: boolean,
): ThinkingLevelMap | undefined {
  const { active, explicitOffWireValue } = normalizeEffortTokens(rawTokens);

  if (active.size === 0) {
    if (mandatory && !toggleable) {
      return { off: null };
    }
    return undefined;
  }

  const levelMap: ThinkingLevelMap = {
    minimal: active.has(ThinkingEffort.Minimal) ? ThinkingEffort.Minimal : null,
    low: active.has(ThinkingEffort.Low) ? ThinkingEffort.Low : null,
    medium: active.has(ThinkingEffort.Medium) ? ThinkingEffort.Medium : null,
    high: active.has(ThinkingEffort.High) ? ThinkingEffort.High : null,
    xhigh: active.has(ThinkingEffort.XHigh) ? ThinkingEffort.XHigh : null,
    max: active.has(ThinkingEffort.Max) ? ThinkingEffort.Max : null,
  };

  if (explicitOffWireValue !== undefined) {
    levelMap.off = explicitOffWireValue;
  } else if (mandatory && !toggleable) {
    levelMap.off = null;
  }

  return levelMap;
}

function collectReasoningEfforts(entry: RemoteModelEntry): {
  readonly tokens: readonly string[];
  readonly mandatory: boolean;
  readonly toggleable: boolean;
  readonly explicitSupported?: boolean;
} {
  const tokens: string[] = [];
  let mandatory = false;
  let toggleable = false;
  let explicitSupported: boolean | undefined;

  const inspectReasoningField = (field: RemoteReasoningField | null | undefined): void => {
    if (field === null || field === undefined) {
      return;
    }
    if (typeof field === "boolean") {
      explicitSupported = field;
      return;
    }
    if (typeof field.supported === "boolean") {
      explicitSupported = field.supported;
    } else if (
      field.mandatory === true ||
      field.default_enabled === true ||
      (field.supported_efforts !== null &&
        field.supported_efforts !== undefined &&
        field.supported_efforts.length > 0) ||
      (field.effort !== null && field.effort !== undefined && field.effort.length > 0)
    ) {
      explicitSupported = true;
    }
    if (field.mandatory === true) {
      mandatory = true;
    }
    if (field.toggle === true) {
      toggleable = true;
    }
    for (const value of field.supported_efforts ?? []) {
      tokens.push(value);
    }
    for (const value of field.effort ?? []) {
      tokens.push(value);
    }
  };

  inspectReasoningField(entry.reasoning);
  inspectReasoningField(entry.capabilities?.reasoning);

  for (const level of entry.reasoning_levels ?? []) {
    tokens.push(level);
  }
  for (const item of entry.supported_reasoning_levels ?? []) {
    tokens.push(typeof item === "string" ? item : item.effort);
  }

  return {
    tokens,
    mandatory,
    toggleable,
    ...(explicitSupported !== undefined ? { explicitSupported } : {}),
  };
}

/**
 * Derive Pi reasoning support and `thinkingLevelMap` from a remote `/v1/models` entry.
 * Returns `{}` (both fields undefined) when the remote payload gives no reasoning signal,
 * allowing callers to fall back to Pi's built-in catalog metadata.
 */
export function deriveThinkingCapabilities(entry: RemoteModelEntry): DerivedThinking {
  const { tokens, mandatory, toggleable, explicitSupported } = collectReasoningEfforts(entry);

  // Explicit `reasoning: false` or `supported: false` always wins over any stray effort lists.
  if (explicitSupported === false) {
    return { reasoning: false };
  }

  const hasReasoningParam = (entry.supported_parameters ?? []).some((param) =>
    REASONING_PARAMETER_NAMES.has(param),
  );

  const thinkingLevelMap = buildThinkingLevelMap(tokens, mandatory, toggleable);
  const hasActiveEfforts =
    thinkingLevelMap !== undefined &&
    ACTIVE_THINKING_EFFORTS.some((effort) => thinkingLevelMap[effort] !== null);

  if (explicitSupported === true || hasActiveEfforts || hasReasoningParam) {
    return {
      reasoning: true,
      ...(thinkingLevelMap !== undefined ? { thinkingLevelMap } : {}),
    };
  }

  if (entry.supported_parameters !== null && entry.supported_parameters !== undefined) {
    // Explicit supported_parameters list was supplied and contains no reasoning parameters.
    return { reasoning: false };
  }

  return {};
}
