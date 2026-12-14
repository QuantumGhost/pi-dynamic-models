import { z } from "zod";
import { FallbackMetadataField, InputModality, KnownWireApi } from "./_enums.js";
import { stripJsonc } from "./_jsonc.js";

const StaticModelMarkerSchema = z.looseObject({
  id: z.string().min(1),
});

const ModelOverrideMarkerSchema = z.looseObject({
  contextWindow: z.number().positive().optional(),
  maxTokens: z.number().positive().optional(),
  reasoning: z.boolean().optional(),
  input: z.array(z.enum(InputModality)).optional(),
});

const ProviderConfigEntrySchema = z.looseObject({
  name: z.string().min(1).optional(),
  baseUrl: z.string().min(1).optional(),
  api: z.string().min(1).optional(),
  oauth: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  authHeader: z.boolean().optional(),
  models: z.array(StaticModelMarkerSchema).optional(),
  modelOverrides: z.record(z.string(), ModelOverrideMarkerSchema).optional(),
});

export const ModelsConfigFileSchema = z.looseObject({
  providers: z.record(z.string(), ProviderConfigEntrySchema),
});

export type ParsedModelsConfigFile = z.infer<typeof ModelsConfigFileSchema>;

export interface EligibleProviderConfig {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly api: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly authHeader: boolean;
  readonly overriddenFieldsByModel?: ReadonlyMap<string, readonly FallbackMetadataField[]>;
}

export enum ModelsConfigParseErrorKind {
  InvalidJson = "invalid_json",
  InvalidSchema = "invalid_schema",
}

export type ModelsConfigParseResult =
  | { readonly ok: true; readonly config: ParsedModelsConfigFile }
  | { readonly ok: false; readonly errorKind: ModelsConfigParseErrorKind };

const RADIUS_OAUTH = "radius";

function extractOverriddenFieldsByModel(
  modelOverrides: z.infer<typeof ProviderConfigEntrySchema>["modelOverrides"],
): ReadonlyMap<string, readonly FallbackMetadataField[]> | undefined {
  if (modelOverrides === undefined) {
    return undefined;
  }

  const byModel = new Map<string, readonly FallbackMetadataField[]>();

  for (const [modelId, override] of Object.entries(modelOverrides)) {
    const fields: FallbackMetadataField[] = [];
    if (override.contextWindow !== undefined) {
      fields.push(FallbackMetadataField.ContextWindow);
    }
    if (override.maxTokens !== undefined) {
      fields.push(FallbackMetadataField.MaxTokens);
    }
    if (override.reasoning !== undefined) {
      fields.push(FallbackMetadataField.Reasoning);
    }
    if (override.input !== undefined) {
      fields.push(FallbackMetadataField.Input);
    }
    if (fields.length > 0) {
      byModel.set(modelId, fields);
    }
  }

  return byModel.size > 0 ? byModel : undefined;
}

export function parseModelsConfigJsonc(rawContent: string): ModelsConfigParseResult {
  const cleaned = stripJsonc(rawContent);
  let parsed: ReturnType<typeof ModelsConfigFileSchema.safeParse>;
  try {
    parsed = ModelsConfigFileSchema.safeParse(JSON.parse(cleaned));
  } catch {
    return { ok: false, errorKind: ModelsConfigParseErrorKind.InvalidJson };
  }
  if (!parsed.success) {
    return { ok: false, errorKind: ModelsConfigParseErrorKind.InvalidSchema };
  }
  return { ok: true, config: parsed.data };
}

/**
 * Select custom providers eligible for automatic `/v1/models` discovery:
 * - Not a Pi built-in provider ID
 * - Not configured with Pi's built-in `oauth: "radius"`
 * - Declares a non-empty `baseUrl`
 * - Omits the `"models"` key (both `[...]` and `[]` opt out of auto-fetching)
 */
export function selectEligibleProviders(
  config: ParsedModelsConfigFile,
  builtinProviderIds: ReadonlySet<string>,
): readonly EligibleProviderConfig[] {
  const eligible: EligibleProviderConfig[] = [];

  for (const [providerId, entry] of Object.entries(config.providers)) {
    if (builtinProviderIds.has(providerId)) {
      continue;
    }
    if (entry.oauth === RADIUS_OAUTH) {
      continue;
    }
    const trimmedBaseUrl = entry.baseUrl?.trim();
    if (!trimmedBaseUrl) {
      continue;
    }
    if (entry.models !== undefined) {
      continue;
    }

    const overriddenFieldsByModel = extractOverriddenFieldsByModel(entry.modelOverrides);
    const provider: EligibleProviderConfig = {
      id: providerId,
      name: entry.name ?? providerId,
      baseUrl: trimmedBaseUrl,
      api: entry.api ?? KnownWireApi.OpenAICompletions,
      authHeader: entry.authHeader ?? false,
      ...(entry.headers !== undefined ? { headers: entry.headers } : {}),
      ...(overriddenFieldsByModel !== undefined ? { overriddenFieldsByModel } : {}),
    };
    eligible.push(provider);
  }

  return eligible;
}
