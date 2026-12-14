import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, FallbackMetadataField } from "./_enums.js";

export const MAX_WARNING_LISTED_MODELS = 3;
const MAX_DISPLAY_TOKEN_LENGTH = 80;

export interface ModelMetadataFallback {
  readonly modelId: string;
  readonly fields: readonly FallbackMetadataField[];
  /** Effective maxTokens applied when MaxTokens fell back (may be clamped to contextWindow). */
  readonly effectiveMaxTokens?: number;
}

export interface ProviderFallbackReport {
  readonly providerId: string;
  readonly models: readonly ModelMetadataFallback[];
  readonly signature: string;
}

export interface ParsedRefreshCommandArgs {
  readonly showFallbacks: boolean;
  readonly providerIds: readonly string[];
  readonly unknownFlags: readonly string[];
}

export interface FormatFallbackDetailsOptions {
  readonly requestedProviderIds?: readonly string[];
  readonly unobservedProviderIds?: readonly string[];
}

const FALLBACK_FIELD_ORDER: ReadonlyMap<FallbackMetadataField, number> = new Map([
  [FallbackMetadataField.ContextWindow, 0],
  [FallbackMetadataField.MaxTokens, 1],
  [FallbackMetadataField.Reasoning, 2],
  [FallbackMetadataField.Input, 3],
]);

function sortFallbackFields(
  fields: readonly FallbackMetadataField[],
): readonly FallbackMetadataField[] {
  const unique = [...new Set(fields)];
  return unique.sort(
    (a, b) => (FALLBACK_FIELD_ORDER.get(a) ?? 99) - (FALLBACK_FIELD_ORDER.get(b) ?? 99),
  );
}

/**
 * Strip ANSI escape sequences and ASCII control characters (0x00–0x1F, 0x7F)
 * and clamp display length so untrusted remote identifiers cannot corrupt TUI
 * or terminal output. Internal maps and lookups retain raw identifiers.
 */
export function sanitizeDisplayToken(
  raw: string,
  maxLength: number = MAX_DISPLAY_TOKEN_LENGTH,
): string {
  let out = "";
  let index = 0;

  while (index < raw.length) {
    const code = raw.charCodeAt(index);

    // Skip ANSI CSI (`ESC [ ... final`) and OSC (`ESC ] ... BEL/ST`) sequences
    if (code === 0x1b) {
      const next = raw.charCodeAt(index + 1);
      if (next === 0x5b) {
        // CSI: ESC [ params intermediate final (0x40..0x7E)
        index += 2;
        while (index < raw.length) {
          const ch = raw.charCodeAt(index);
          index += 1;
          if (ch >= 0x40 && ch <= 0x7e) {
            break;
          }
        }
        continue;
      }
      if (next === 0x5d) {
        // OSC: ESC ] ... BEL (0x07) or ST (ESC \)
        index += 2;
        while (index < raw.length) {
          const ch = raw.charCodeAt(index);
          if (ch === 0x07) {
            index += 1;
            break;
          }
          if (ch === 0x1b && raw.charCodeAt(index + 1) === 0x5c) {
            index += 2;
            break;
          }
          index += 1;
        }
        continue;
      }
      index += 1;
      continue;
    }

    // Strip ASCII C0 control characters (0x00..0x1F) and DEL (0x7F)
    if (code < 0x20 || code === 0x7f) {
      index += 1;
      continue;
    }

    out += raw[index] ?? "";
    index += 1;
  }

  const trimmed = out.trim();
  if (trimmed.length === 0) {
    return "<unnamed>";
  }
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(1, maxLength - 3))}...`;
}

/**
 * Build a deterministic, collision-free fallback report for a provider.
 * Returns `undefined` when no models fell back to hardcoded default metadata.
 */
export function buildProviderFallbackReport(
  providerId: string,
  models: readonly ModelMetadataFallback[],
): ProviderFallbackReport | undefined {
  const normalized: ModelMetadataFallback[] = [];
  for (const entry of models) {
    const sortedFields = sortFallbackFields(entry.fields);
    if (sortedFields.length > 0) {
      const hasMaxTokens = sortedFields.includes(FallbackMetadataField.MaxTokens);
      normalized.push({
        modelId: entry.modelId,
        fields: sortedFields,
        ...(hasMaxTokens && entry.effectiveMaxTokens !== undefined
          ? { effectiveMaxTokens: entry.effectiveMaxTokens }
          : {}),
      });
    }
  }
  if (normalized.length === 0) {
    return undefined;
  }

  const signatureTuples = [...normalized]
    .sort((a, b) => a.modelId.localeCompare(b.modelId))
    .map((entry) => [entry.modelId, entry.fields, entry.effectiveMaxTokens ?? null]);

  return {
    providerId,
    models: normalized,
    signature: JSON.stringify([providerId, signatureTuples]),
  };
}

/**
 * Non-destructively derive a visible `ProviderFallbackReport` from a raw
 * (unfiltered) fallback list and the latest `models.json` `modelOverrides`.
 */
export function deriveFallbackReportWithOverrides(
  providerId: string,
  rawFallbacks: readonly ModelMetadataFallback[],
  overriddenFieldsByModel: ReadonlyMap<string, readonly FallbackMetadataField[]> | undefined,
): ProviderFallbackReport | undefined {
  if (rawFallbacks.length === 0) {
    return undefined;
  }
  if (overriddenFieldsByModel === undefined || overriddenFieldsByModel.size === 0) {
    return buildProviderFallbackReport(providerId, rawFallbacks);
  }

  const remaining: ModelMetadataFallback[] = [];
  for (const entry of rawFallbacks) {
    const overrides = overriddenFieldsByModel.get(entry.modelId);
    if (overrides === undefined || overrides.length === 0) {
      remaining.push(entry);
      continue;
    }
    const overrideSet = new Set(overrides);
    const fields = entry.fields.filter((field) => !overrideSet.has(field));
    if (fields.length > 0) {
      const hasMaxTokens = fields.includes(FallbackMetadataField.MaxTokens);
      remaining.push({
        modelId: entry.modelId,
        fields,
        ...(hasMaxTokens && entry.effectiveMaxTokens !== undefined
          ? { effectiveMaxTokens: entry.effectiveMaxTokens }
          : {}),
      });
    }
  }

  return buildProviderFallbackReport(providerId, remaining);
}

/**
 * Format a single aggregated, truncated warning line for a provider.
 */
export function formatProviderFallbackWarning(
  report: ProviderFallbackReport,
  maxListedModels: number = MAX_WARNING_LISTED_MODELS,
): string {
  const total = report.models.length;
  const shown = report.models
    .slice(0, maxListedModels)
    .map((entry) => sanitizeDisplayToken(entry.modelId));
  const remaining = total - shown.length;
  const modelList = remaining > 0 ? `${shown.join(", ")}, and ${remaining} more` : shown.join(", ");
  const noun = total === 1 ? "model" : "models";

  return `${sanitizeDisplayToken(report.providerId)}: ${total} ${noun} fell back to default metadata (${modelList}). Run /models-refresh --fallbacks for details or set modelOverrides in models.json.`;
}

export function formatFallbackFieldDefault(
  field: FallbackMetadataField,
  effectiveMaxTokens?: number,
): string {
  switch (field) {
    case FallbackMetadataField.ContextWindow:
      return `contextWindow=${DEFAULT_CONTEXT_WINDOW}`;
    case FallbackMetadataField.MaxTokens:
      if (effectiveMaxTokens !== undefined && effectiveMaxTokens < DEFAULT_MAX_TOKENS) {
        return `maxTokens=${effectiveMaxTokens} (default ${DEFAULT_MAX_TOKENS} clamped)`;
      }
      return `maxTokens=${effectiveMaxTokens ?? DEFAULT_MAX_TOKENS}`;
    case FallbackMetadataField.Reasoning:
      return "reasoning=false";
    case FallbackMetadataField.Input:
      return 'input=["text"]';
  }
}

/**
 * Format a full per-provider, per-model fallback breakdown for `/models-refresh --fallbacks`.
 */
export function formatFallbackDetailsReport(
  reports: readonly ProviderFallbackReport[],
  options: FormatFallbackDetailsOptions = {},
): string {
  const unobserved = (options.unobservedProviderIds ?? []).map((id) => sanitizeDisplayToken(id));
  const requested = (options.requestedProviderIds ?? []).map((id) => sanitizeDisplayToken(id));

  if (reports.length === 0) {
    if (unobserved.length > 0) {
      return `No live /v1/models response has been observed yet in this session for: ${unobserved.join(", ")} (only cached or 304 responses so far). Run /models-refresh to fetch fresh metadata and check for fallbacks.`;
    }
    if (requested.length > 0) {
      return `No default-metadata fallbacks recorded for: ${requested.join(", ")}.`;
    }
    return "No models are currently using hardcoded default metadata.";
  }

  const lines: string[] = ["Dynamic models using hardcoded default metadata:"];
  for (const report of reports) {
    lines.push("");
    lines.push(
      `[${sanitizeDisplayToken(report.providerId)}] (${report.models.length} ${report.models.length === 1 ? "model" : "models"})`,
    );
    for (const model of report.models) {
      const details = model.fields
        .map((field) => formatFallbackFieldDefault(field, model.effectiveMaxTokens))
        .join(", ");
      lines.push(`  - ${sanitizeDisplayToken(model.modelId)}: ${details}`);
    }
  }
  if (unobserved.length > 0) {
    lines.push("");
    lines.push(
      `Note: no live /v1/models response observed yet this session for: ${unobserved.join(", ")}. Run /models-refresh to inspect them.`,
    );
  }
  lines.push("");
  lines.push('Tip: set "modelOverrides" for these model IDs in models.json to silence warnings.');

  return lines.join("\n");
}

const FALLBACKS_FLAG = "--fallbacks";

export function parseRefreshCommandArgs(rawArgs: string): ParsedRefreshCommandArgs {
  const tokens = rawArgs
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  let showFallbacks = false;
  const providerIds: string[] = [];
  const unknownFlags: string[] = [];

  for (const token of tokens) {
    if (token === FALLBACKS_FLAG) {
      showFallbacks = true;
      continue;
    }
    if (token.startsWith("--")) {
      if (!unknownFlags.includes(token)) {
        unknownFlags.push(token);
      }
      continue;
    }
    if (!providerIds.includes(token)) {
      providerIds.push(token);
    }
  }

  return { showFallbacks, providerIds, unknownFlags };
}
