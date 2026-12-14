import { z } from "zod";
import { KnownWireApi } from "./_enums.js";
import { stripJsonc } from "./_jsonc.js";

const StaticModelMarkerSchema = z.looseObject({
  id: z.string().min(1),
});

const ProviderConfigEntrySchema = z.looseObject({
  name: z.string().min(1).optional(),
  baseUrl: z.string().min(1).optional(),
  api: z.string().min(1).optional(),
  oauth: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  authHeader: z.boolean().optional(),
  models: z.array(StaticModelMarkerSchema).optional(),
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
}

export enum ModelsConfigParseErrorKind {
  InvalidJson = "invalid_json",
  InvalidSchema = "invalid_schema",
}

export type ModelsConfigParseResult =
  | { readonly ok: true; readonly config: ParsedModelsConfigFile }
  | { readonly ok: false; readonly errorKind: ModelsConfigParseErrorKind };

const RADIUS_OAUTH = "radius";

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

    const provider: EligibleProviderConfig = {
      id: providerId,
      name: entry.name ?? providerId,
      baseUrl: trimmedBaseUrl,
      api: entry.api ?? KnownWireApi.OpenAICompletions,
      authHeader: entry.authHeader ?? false,
      ...(entry.headers !== undefined ? { headers: entry.headers } : {}),
    };
    eligible.push(provider);
  }

  return eligible;
}
