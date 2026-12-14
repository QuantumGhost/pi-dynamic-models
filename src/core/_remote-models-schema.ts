import { z } from "zod";

const NumericLikeSchema = z.union([z.number(), z.string()]);

const OpenRouterPricingOverrideSchema = z.looseObject({
  min_prompt_tokens: z.number().optional(),
  prompt: NumericLikeSchema.nullish(),
  completion: NumericLikeSchema.nullish(),
  input_cache_read: NumericLikeSchema.nullish(),
  input_cache_write: NumericLikeSchema.nullish(),
  utc_start: NumericLikeSchema.nullish(),
  utc_end: NumericLikeSchema.nullish(),
  utc_days: z.array(NumericLikeSchema).nullish(),
});

const OpenRouterPricingSchema = z.looseObject({
  prompt: NumericLikeSchema.nullish(),
  completion: NumericLikeSchema.nullish(),
  input_cache_read: NumericLikeSchema.nullish(),
  input_cache_write: NumericLikeSchema.nullish(),
  cache_read: NumericLikeSchema.nullish(),
  cache_write: NumericLikeSchema.nullish(),
  input: NumericLikeSchema.nullish(),
  output: NumericLikeSchema.nullish(),
  overrides: z.array(OpenRouterPricingOverrideSchema).nullish(),
});

const OpenCodeCacheWriteSchema = z.union([z.number(), z.record(z.string(), z.number())]);

const OpenCodeCostCacheSchema = z.looseObject({
  read: z.number().nullish(),
  write: OpenCodeCacheWriteSchema.nullish(),
});

const OpenCodeContextConditionSchema = z.looseObject({
  context: z
    .looseObject({
      gt: z.number().optional(),
      gte: z.number().optional(),
    })
    .optional(),
});

const OpenCodeInputOverrideSchema = z.looseObject({
  when: OpenCodeContextConditionSchema.optional(),
  price: z.number().optional(),
  cache: OpenCodeCostCacheSchema.nullish(),
});

const OpenCodeOutputOverrideSchema = z.looseObject({
  when: OpenCodeContextConditionSchema.optional(),
  price: z.number().optional(),
});

const OpenCodeTextCostSchema = z.looseObject({
  input: z
    .looseObject({
      price: z.number().nullish(),
      cache: OpenCodeCostCacheSchema.nullish(),
      overrides: z.array(OpenCodeInputOverrideSchema).nullish(),
    })
    .nullish(),
  output: z
    .looseObject({
      price: z.number().nullish(),
      overrides: z.array(OpenCodeOutputOverrideSchema).nullish(),
    })
    .nullish(),
});

const RemoteCostSchema = z.looseObject({
  text: OpenCodeTextCostSchema.nullish(),
  input: z.number().nullish(),
  output: z.number().nullish(),
  cacheRead: z.number().nullish(),
  cacheWrite: z.number().nullish(),
  cache_read: z.number().nullish(),
  cache_write: z.number().nullish(),
});

const RemoteArchitectureSchema = z.looseObject({
  modality: z.string().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
});

const RemoteModalitiesSchema = z.looseObject({
  input: z.array(z.string()).nullish(),
  output: z.array(z.string()).nullish(),
});

const RemoteTopProviderSchema = z.looseObject({
  context_length: z.number().nullish(),
  max_completion_tokens: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
});

const RemoteLimitSchema = z.looseObject({
  context: z.number().nullish(),
  input: z.number().nullish(),
  output: z.number().nullish(),
});

const RemoteReasoningObjectSchema = z.looseObject({
  mandatory: z.boolean().nullish(),
  default_enabled: z.boolean().nullish(),
  supported_efforts: z.array(z.string()).nullish(),
  supported: z.boolean().nullish(),
  toggle: z.boolean().nullish(),
  effort: z.array(z.string()).nullish(),
});

const RemoteReasoningFieldSchema = z.union([z.boolean(), RemoteReasoningObjectSchema]);

const RemoteReasoningLevelItemSchema = z.union([z.string(), z.looseObject({ effort: z.string() })]);

const RemoteCapabilitiesSchema = z.looseObject({
  reasoning: RemoteReasoningFieldSchema.nullish(),
  vision: z.boolean().nullish(),
  image: z.boolean().nullish(),
});

export const RemoteModelEntrySchema = z.looseObject({
  id: z.string().min(1),
  name: z.string().nullish(),
  display_name: z.string().nullish(),
  canonical_slug: z.string().nullish(),
  canonical_id: z.string().nullish(),
  type: z.string().nullish(),
  context_length: z.number().nullish(),
  context_window: z.number().nullish(),
  max_context_length: z.number().nullish(),
  max_input_tokens: z.number().nullish(),
  max_output_tokens: z.number().nullish(),
  max_completion_tokens: z.number().nullish(),
  max_tokens: z.number().nullish(),
  top_provider: RemoteTopProviderSchema.nullish(),
  limit: RemoteLimitSchema.nullish(),
  architecture: RemoteArchitectureSchema.nullish(),
  modalities: RemoteModalitiesSchema.nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
  pricing: OpenRouterPricingSchema.nullish(),
  cost: RemoteCostSchema.nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  reasoning: RemoteReasoningFieldSchema.nullish(),
  reasoning_levels: z.array(z.string()).nullish(),
  supported_reasoning_levels: z.array(RemoteReasoningLevelItemSchema).nullish(),
  capabilities: RemoteCapabilitiesSchema.nullish(),
  endpoints: z.array(z.string()).nullish(),
});

export const RemoteModelsResponseSchema = z.union([
  z.looseObject({
    data: z.array(RemoteModelEntrySchema),
    has_more: z.boolean().optional(),
    last_id: z.string().nullish(),
  }),
  z.array(RemoteModelEntrySchema),
]);

export type RemoteModelEntry = z.infer<typeof RemoteModelEntrySchema>;
export type RemoteOpenRouterPricing = z.infer<typeof OpenRouterPricingSchema>;
export type RemoteCostField = z.infer<typeof RemoteCostSchema>;
export type RemoteReasoningField = z.infer<typeof RemoteReasoningFieldSchema>;

export enum RemotePayloadErrorKind {
  InvalidJson = "invalid_json",
  InvalidSchema = "invalid_schema",
}

export type RemoteModelsParseResult =
  | {
      readonly ok: true;
      readonly entries: readonly RemoteModelEntry[];
      readonly hasMore: boolean;
      readonly lastId?: string;
    }
  | { readonly ok: false; readonly errorKind: RemotePayloadErrorKind };

export function parseRemoteModelsJson(rawText: string): RemoteModelsParseResult {
  let parsed: ReturnType<typeof RemoteModelsResponseSchema.safeParse>;
  try {
    parsed = RemoteModelsResponseSchema.safeParse(JSON.parse(rawText));
  } catch {
    return { ok: false, errorKind: RemotePayloadErrorKind.InvalidJson };
  }
  if (!parsed.success) {
    return { ok: false, errorKind: RemotePayloadErrorKind.InvalidSchema };
  }
  if (Array.isArray(parsed.data)) {
    return { ok: true, entries: parsed.data, hasMore: false };
  }
  const hasMore = parsed.data.has_more === true;
  const rawLastId = parsed.data.last_id?.trim();
  const lastId = rawLastId && rawLastId.length > 0 ? rawLastId : undefined;
  return {
    ok: true,
    entries: parsed.data.data,
    hasMore,
    ...(lastId !== undefined ? { lastId } : {}),
  };
}
