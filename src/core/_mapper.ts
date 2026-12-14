import type { Api, Model, ModelInputModality } from "@earendil-works/pi-ai";
import type { BuiltinCatalogIndex } from "./_builtin-catalog.js";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  FallbackMetadataField,
  InputModality,
  RemoteModelType,
} from "./_enums.js";
import {
  deriveFallbackReportWithOverrides,
  type ModelMetadataFallback,
  type ProviderFallbackReport,
} from "./_fallbacks.js";
import { extractModelCost, ZERO_MODEL_COST } from "./_pricing.js";
import type { RemoteModelEntry } from "./_remote-models-schema.js";
import { deriveThinkingCapabilities } from "./_thinking.js";

const NON_CHAT_MODEL_TYPES: ReadonlySet<string> = new Set([
  RemoteModelType.Embedding,
  RemoteModelType.Decision,
  RemoteModelType.Classifier,
  RemoteModelType.Image,
  RemoteModelType.Audio,
  RemoteModelType.Moderation,
  RemoteModelType.Rerank,
]);

const BATCH_ONLY_ENDPOINT = "/api/v1/batches";
const BATCH_SUFFIX_RE = /:batch$/i;
const FREE_SUFFIX_RE = /(?:[:_-])free$/i;
const EMBEDDING_ID_RE = /(?:^|[-_/:])embeddings?(?:[-_/:]|$)/i;

export interface MapRemoteModelsOptions {
  readonly providerId: string;
  readonly baseUrl: string;
  readonly api: Api;
  readonly builtinCatalog: BuiltinCatalogIndex;
  readonly overriddenFieldsByModel?: ReadonlyMap<string, readonly FallbackMetadataField[]>;
}

export interface MappedRemoteModelResult {
  readonly model: Model<Api>;
  /** Raw fallback fields before `modelOverrides` are applied. */
  readonly rawFallbackFields: readonly FallbackMetadataField[];
  /** Effective fallback fields after subtracting `modelOverrides`. */
  readonly fallbackFields: readonly FallbackMetadataField[];
}

export interface MappedRemoteModelsWithFallbacks {
  readonly models: readonly Model<Api>[];
  /** Unfiltered fallback entries before `modelOverrides`, retained for non-destructive re-derivation. */
  readonly rawFallbacks: readonly ModelMetadataFallback[];
  /** Visible fallback report after applying `options.overriddenFieldsByModel`. */
  readonly fallbackReport?: ProviderFallbackReport;
}

function firstPositiveInteger(values: readonly (number | null | undefined)[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      const truncated = Math.trunc(value);
      if (truncated >= 1) {
        return truncated;
      }
    }
  }
  return undefined;
}

function firstNonEmptyStringArray(
  candidates: readonly (readonly string[] | null | undefined)[],
): readonly string[] | undefined {
  for (const candidate of candidates) {
    if (candidate !== null && candidate !== undefined && candidate.length > 0) {
      return candidate;
    }
  }
  return undefined;
}

function isImageModalityToken(token: string): boolean {
  const lower = token.trim().toLowerCase();
  return lower === InputModality.Image || lower.startsWith("image/");
}

function isTextModalityToken(token: string): boolean {
  const lower = token.trim().toLowerCase();
  return lower === InputModality.Text || lower.startsWith("text/");
}

function extractInputModalities(entry: RemoteModelEntry): ModelInputModality[] | undefined {
  const explicitList = firstNonEmptyStringArray([
    entry.architecture?.input_modalities,
    entry.modalities?.input,
    entry.input_modalities,
  ]);

  if (explicitList !== undefined) {
    const hasImage = explicitList.some(isImageModalityToken);
    return hasImage ? [InputModality.Text, InputModality.Image] : [InputModality.Text];
  }

  const archModality = entry.architecture?.modality;
  if (archModality) {
    const inputSide = archModality.split("->")[0] ?? archModality;
    const tokens = inputSide.split("+").map((part) => part.trim());
    if (tokens.some((token) => token.length > 0)) {
      const hasImage = tokens.some(isImageModalityToken);
      return hasImage ? [InputModality.Text, InputModality.Image] : [InputModality.Text];
    }
  }

  if (entry.capabilities?.vision === true || entry.capabilities?.image === true) {
    return [InputModality.Text, InputModality.Image];
  }
  if (entry.capabilities?.vision === false || entry.capabilities?.image === false) {
    return [InputModality.Text];
  }

  return undefined;
}

function collectCanonicalIds(entry: RemoteModelEntry): readonly string[] {
  const ids: string[] = [];
  if (entry.canonical_id && entry.canonical_id.trim().length > 0) {
    ids.push(entry.canonical_id.trim());
  }
  if (entry.canonical_slug && entry.canonical_slug.trim().length > 0) {
    ids.push(entry.canonical_slug.trim());
  }
  return ids;
}

export interface ChatCapabilityContext {
  readonly builtinCatalog?: BuiltinCatalogIndex;
  readonly preferredProvider?: string;
}

/**
 * Determine whether a remote `/v1/models` entry represents a chat-capable text model.
 * Excludes embeddings, decision/classifier models, image-only generators, and batch-only aliases.
 */
export function isChatCapableRemoteModel(
  entry: RemoteModelEntry,
  context: ChatCapabilityContext = {},
): boolean {
  if (BATCH_SUFFIX_RE.test(entry.id.trim())) {
    return false;
  }

  const normalizedType = entry.type?.trim().toLowerCase();
  if (normalizedType !== undefined && NON_CHAT_MODEL_TYPES.has(normalizedType)) {
    return false;
  }

  if (
    entry.endpoints &&
    entry.endpoints.length > 0 &&
    entry.endpoints.every((endpoint) => endpoint === BATCH_ONLY_ENDPOINT)
  ) {
    return false;
  }

  const outputModalities = firstNonEmptyStringArray([
    entry.architecture?.output_modalities,
    entry.modalities?.output,
    entry.output_modalities,
  ]);
  if (outputModalities !== undefined) {
    if (!outputModalities.some(isTextModalityToken)) {
      return false;
    }
  } else if (entry.architecture?.modality?.includes("->")) {
    const outputSide = entry.architecture.modality.split("->")[1] ?? "";
    const outputTokens = outputSide
      .split("+")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (outputTokens.length > 0 && !outputTokens.some(isTextModalityToken)) {
      return false;
    }
  }

  // When the endpoint does not explicitly label `type: "chat"` (e.g. minimal Anthropic `/v1/models`),
  // also filter known non-chat models from Pi's built-in catalog and conservative embedding IDs.
  if (normalizedType !== RemoteModelType.Chat) {
    if (EMBEDDING_ID_RE.test(entry.id)) {
      return false;
    }
    if (
      context.builtinCatalog?.isKnownNonChatModel(
        entry.id,
        collectCanonicalIds(entry),
        context.preferredProvider,
      )
    ) {
      return false;
    }
  }

  return true;
}

function isFreeModelId(id: string): boolean {
  return FREE_SUFFIX_RE.test(id.trim());
}

/**
 * Map a single remote `/v1/models` entry to a Pi `Model<Api>` and report which of the
 * 4 tracked metadata fields (`contextWindow`, `maxTokens`, `reasoning`, `input`)
 * fell back to hardcoded defaults.
 */
export function mapRemoteModelEntryWithFallbacks(
  entry: RemoteModelEntry,
  options: MapRemoteModelsOptions,
): MappedRemoteModelResult {
  const preferredProvider = options.builtinCatalog.inferProviderFromBaseUrl(options.baseUrl);
  const builtin = options.builtinCatalog.findMatch(
    entry.id,
    collectCanonicalIds(entry),
    preferredProvider,
  );
  const overrides = new Set(options.overriddenFieldsByModel?.get(entry.id) ?? []);
  const rawFallbackFields: FallbackMetadataField[] = [];

  const remoteName = entry.name?.trim() || entry.display_name?.trim();
  const name = remoteName || builtin?.name || entry.id;

  const remoteContextWindow = firstPositiveInteger([
    entry.top_provider?.context_length,
    entry.context_window,
    entry.context_length,
    entry.max_context_length,
    entry.limit?.context,
    entry.max_input_tokens,
    entry.limit?.input,
  ]);
  if (remoteContextWindow === undefined && builtin?.contextWindow === undefined) {
    rawFallbackFields.push(FallbackMetadataField.ContextWindow);
  }
  const contextWindow = remoteContextWindow ?? builtin?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;

  const remoteMaxTokens = firstPositiveInteger([
    entry.top_provider?.max_completion_tokens,
    entry.top_provider?.max_output_tokens,
    entry.max_output_tokens,
    entry.max_completion_tokens,
    entry.max_tokens,
    entry.limit?.output,
  ]);
  if (remoteMaxTokens === undefined && builtin?.maxTokens === undefined) {
    rawFallbackFields.push(FallbackMetadataField.MaxTokens);
  }
  const rawMaxTokens = remoteMaxTokens ?? builtin?.maxTokens ?? DEFAULT_MAX_TOKENS;
  const maxTokens = Math.min(rawMaxTokens, contextWindow);

  const remoteInput = extractInputModalities(entry);
  if (remoteInput === undefined && builtin === undefined) {
    rawFallbackFields.push(FallbackMetadataField.Input);
  }
  const input: ModelInputModality[] = remoteInput
    ? [...remoteInput]
    : builtin
      ? [...builtin.input]
      : [InputModality.Text];

  const remoteThinking = deriveThinkingCapabilities(entry);
  if (remoteThinking.reasoning === undefined && builtin === undefined) {
    rawFallbackFields.push(FallbackMetadataField.Reasoning);
  }
  const reasoning = remoteThinking.reasoning ?? builtin?.reasoning ?? false;
  const thinkingLevelMap =
    remoteThinking.thinkingLevelMap ??
    (remoteThinking.reasoning === undefined ? builtin?.thinkingLevelMap : undefined);

  const remoteCost = extractModelCost(entry);
  const cost =
    remoteCost ?? (isFreeModelId(entry.id) ? ZERO_MODEL_COST : (builtin?.cost ?? ZERO_MODEL_COST));

  const fallbackFields = rawFallbackFields.filter((field) => !overrides.has(field));

  return {
    model: {
      id: entry.id,
      name,
      api: options.api,
      provider: options.providerId,
      baseUrl: options.baseUrl,
      reasoning,
      ...(thinkingLevelMap !== undefined ? { thinkingLevelMap } : {}),
      input,
      cost,
      contextWindow,
      maxTokens,
    },
    rawFallbackFields,
    fallbackFields,
  };
}

/**
 * Map a single remote `/v1/models` entry to a Pi `Model<Api>`.
 * Priority order: remote authoritative fields > Pi built-in catalog match > safe defaults.
 * Wire protocol (`api`) ALWAYS comes from provider-level configuration.
 */
export function mapRemoteModelEntry(
  entry: RemoteModelEntry,
  options: MapRemoteModelsOptions,
): Model<Api> {
  return mapRemoteModelEntryWithFallbacks(entry, options).model;
}

/**
 * Filter, deduplicate, and map a list of remote `/v1/models` entries into Pi chat models
 * alongside raw and override-filtered fallback diagnostics.
 */
export function mapRemoteModelsWithFallbacks(
  entries: readonly RemoteModelEntry[],
  options: MapRemoteModelsOptions,
): MappedRemoteModelsWithFallbacks {
  const seenIds = new Set<string>();
  const models: Model<Api>[] = [];
  const rawFallbacks: ModelMetadataFallback[] = [];
  const preferredProvider = options.builtinCatalog.inferProviderFromBaseUrl(options.baseUrl);
  const chatContext: ChatCapabilityContext = {
    builtinCatalog: options.builtinCatalog,
    ...(preferredProvider !== undefined ? { preferredProvider } : {}),
  };

  for (const entry of entries) {
    if (seenIds.has(entry.id)) {
      continue;
    }
    if (!isChatCapableRemoteModel(entry, chatContext)) {
      continue;
    }
    seenIds.add(entry.id);
    const mapped = mapRemoteModelEntryWithFallbacks(entry, options);
    models.push(mapped.model);
    if (mapped.rawFallbackFields.length > 0) {
      const hasMaxTokens = mapped.rawFallbackFields.includes(FallbackMetadataField.MaxTokens);
      rawFallbacks.push({
        modelId: mapped.model.id,
        fields: mapped.rawFallbackFields,
        ...(hasMaxTokens ? { effectiveMaxTokens: mapped.model.maxTokens } : {}),
      });
    }
  }

  const fallbackReport = deriveFallbackReportWithOverrides(
    options.providerId,
    rawFallbacks,
    options.overriddenFieldsByModel,
  );
  return {
    models,
    rawFallbacks,
    ...(fallbackReport !== undefined ? { fallbackReport } : {}),
  };
}

/**
 * Filter, deduplicate, and map a list of remote `/v1/models` entries into Pi chat models.
 */
export function mapRemoteModels(
  entries: readonly RemoteModelEntry[],
  options: MapRemoteModelsOptions,
): readonly Model<Api>[] {
  return mapRemoteModelsWithFallbacks(entries, options).models;
}
