import type {
  Api,
  ApiStreamOptions,
  AssistantMessageEventStream,
  Model,
  ProviderHeaders,
  SimpleStreamOptions,
  StreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { KnownWireApi } from "../core/index.js";

function hasNonEmptyHeader(headers: ProviderHeaders | undefined, expectedLower: string): boolean {
  if (headers === undefined) {
    return false;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === expectedLower && value !== null && value.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function hasAnyActiveHeader(headers: ProviderHeaders | undefined): boolean {
  if (headers === undefined) {
    return false;
  }
  return Object.values(headers).some((value) => value !== null && value.trim().length > 0);
}

/**
 * Support custom-header-only endpoints on OpenAI and Anthropic transports
 * without fabricating an Authorization or x-api-key header on the wire:
 * when custom headers are present without `apiKey` (and without a transport-recognized
 * auth header), passing `apiKey: "unused"` satisfies Pi's client constructor while
 * a `null` header tells the underlying SDK to omit its default auth header.
 * Requests with neither `apiKey` nor custom headers are left untouched.
 */
export function prepareHeaderOnlyStreamOptions<T extends StreamOptions>(
  api: Api,
  options: T | undefined,
): T | undefined {
  if (options === undefined || options.apiKey) {
    return options;
  }

  const headers = options.headers;
  if (!hasAnyActiveHeader(headers)) {
    return options;
  }

  const hasBearerOrCf =
    hasNonEmptyHeader(headers, "authorization") ||
    hasNonEmptyHeader(headers, "cf-aig-authorization");

  if (api === KnownWireApi.OpenAICompletions || api === KnownWireApi.OpenAIResponses) {
    if (hasBearerOrCf) {
      return options;
    }
    const mergedHeaders: ProviderHeaders = { Authorization: null, ...headers };
    return { ...options, apiKey: "unused", headers: mergedHeaders };
  }

  if (api === KnownWireApi.AnthropicMessages) {
    if (hasBearerOrCf || hasNonEmptyHeader(headers, "x-api-key")) {
      return options;
    }
    const mergedHeaders: ProviderHeaders = { "x-api-key": null, ...headers };
    return { ...options, apiKey: "unused", headers: mergedHeaders };
  }

  return options;
}

function resolveApiProvider(api: Api) {
  const registered = getApiProvider(api);
  if (registered === undefined) {
    throw new Error(`No API implementation available for wire protocol "${api}"`);
  }
  return registered;
}

export function streamWithApi<TApi extends Api>(
  model: Model<TApi>,
  context: TranscriptContext,
  options?: ApiStreamOptions<TApi>,
): AssistantMessageEventStream {
  return resolveApiProvider(model.api).stream(
    model,
    context,
    prepareHeaderOnlyStreamOptions(model.api, options),
  );
}

export function streamSimpleWithApi(
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  return resolveApiProvider(model.api).streamSimple(
    model,
    context,
    prepareHeaderOnlyStreamOptions(model.api, options),
  );
}
