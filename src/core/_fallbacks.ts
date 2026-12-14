import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, FallbackMetadataField } from "./_enums.js";

export const MAX_WARNING_LISTED_MODELS = 3;

export interface ModelMetadataFallback {
  readonly modelId: string;
  readonly fields: readonly FallbackMetadataField[];
}

export interface ProviderFallbackReport {
  readonly providerId: string;
  readonly models: readonly ModelMetadataFallback[];
  readonly signature: string;
}

export interface ParsedRefreshCommandArgs {
  readonly showFallbacks: boolean;
  readonly providerIds: readonly string[];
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
 * Build a deterministic, deduplicatable fallback report for a provider.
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
      normalized.push({ modelId: entry.modelId, fields: sortedFields });
    }
  }
  if (normalized.length === 0) {
    return undefined;
  }

  const signatureParts = [...normalized]
    .sort((a, b) => a.modelId.localeCompare(b.modelId))
    .map((entry) => `${entry.modelId}:${entry.fields.join(",")}`);

  return {
    providerId,
    models: normalized,
    signature: `${providerId}|${signatureParts.join(";")}`,
  };
}

/**
 * Remove any fallback fields now explicitly covered by `modelOverrides`.
 */
export function filterReportByModelOverrides(
  report: ProviderFallbackReport,
  overriddenFieldsByModel: Readonly<Record<string, readonly FallbackMetadataField[]>> | undefined,
): ProviderFallbackReport | undefined {
  if (overriddenFieldsByModel === undefined) {
    return report;
  }

  const remaining: ModelMetadataFallback[] = [];
  for (const entry of report.models) {
    const overrides = overriddenFieldsByModel[entry.modelId];
    if (overrides === undefined || overrides.length === 0) {
      remaining.push(entry);
      continue;
    }
    const overrideSet = new Set(overrides);
    const fields = entry.fields.filter((field) => !overrideSet.has(field));
    if (fields.length > 0) {
      remaining.push({ modelId: entry.modelId, fields });
    }
  }

  return buildProviderFallbackReport(report.providerId, remaining);
}

/**
 * Format a single aggregated, truncated warning line for a provider.
 */
export function formatProviderFallbackWarning(
  report: ProviderFallbackReport,
  maxListedModels: number = MAX_WARNING_LISTED_MODELS,
): string {
  const total = report.models.length;
  const shown = report.models.slice(0, maxListedModels).map((entry) => entry.modelId);
  const remaining = total - shown.length;
  const modelList = remaining > 0 ? `${shown.join(", ")}, and ${remaining} more` : shown.join(", ");
  const noun = total === 1 ? "model" : "models";

  return `${report.providerId}: ${total} ${noun} fell back to default metadata (${modelList}). Run /models-refresh --fallbacks for details or set modelOverrides in models.json.`;
}

export function formatFallbackFieldDefault(field: FallbackMetadataField): string {
  switch (field) {
    case FallbackMetadataField.ContextWindow:
      return `contextWindow=${DEFAULT_CONTEXT_WINDOW}`;
    case FallbackMetadataField.MaxTokens:
      return `maxTokens=${DEFAULT_MAX_TOKENS}`;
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
  requestedProviderIds?: readonly string[],
): string {
  if (reports.length === 0) {
    if (requestedProviderIds !== undefined && requestedProviderIds.length > 0) {
      return `No default-metadata fallbacks recorded for: ${requestedProviderIds.join(", ")}.`;
    }
    return "No models are currently using hardcoded default metadata.";
  }

  const lines: string[] = ["Dynamic models using hardcoded default metadata:"];
  for (const report of reports) {
    lines.push("");
    lines.push(
      `[${report.providerId}] (${report.models.length} ${report.models.length === 1 ? "model" : "models"})`,
    );
    for (const model of report.models) {
      const details = model.fields.map(formatFallbackFieldDefault).join(", ");
      lines.push(`  - ${model.modelId}: ${details}`);
    }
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

  for (const token of tokens) {
    if (token === FALLBACKS_FLAG) {
      showFallbacks = true;
      continue;
    }
    if (!providerIds.includes(token)) {
      providerIds.push(token);
    }
  }

  return { showFallbacks, providerIds };
}
