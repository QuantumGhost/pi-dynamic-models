import { type FetchFunction, ModelsError } from "@earendil-works/pi-ai";
import {
  appendQueryParam,
  buildModelsEndpointUrls,
  buildRequestHeaders,
  parseRemoteModelsJson,
  type RemoteModelEntry,
  RemotePayloadErrorKind,
} from "../core/index.js";

export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const MAX_SAME_ORIGIN_REDIRECTS = 3;
const MAX_PAGINATION_PAGES = 20;
const REDIRECT_STATUS_CODES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export enum RemoteFetchStatus {
  Ok = "ok",
  NotModified = "not_modified",
}

export type RemoteFetchResult =
  | {
      readonly status: RemoteFetchStatus.Ok;
      readonly entries: readonly RemoteModelEntry[];
      readonly etag?: string;
      readonly lastModified?: number;
    }
  | {
      readonly status: RemoteFetchStatus.NotModified;
      readonly etag?: string;
      readonly lastModified?: number;
    };

export interface FetchRemoteModelsOptions {
  readonly providerId: string;
  readonly baseUrl: string;
  readonly api: string;
  readonly apiKey?: string;
  readonly resolvedHeaders?: Readonly<Record<string, string>>;
  readonly authHeader: boolean;
  readonly etag?: string;
  readonly lastModified?: number;
  readonly force: boolean;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetchFn?: FetchFunction;
}

function parseHttpDateToEpochMs(raw: string | null): number | undefined {
  if (raw === null) {
    return undefined;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

function formatEpochMsAsHttpDate(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms)) {
    return undefined;
  }
  return new Date(ms).toUTCString();
}

function sanitizeUrlForDiagnostics(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "<invalid-url>";
  }
}

function parseRemoteModelsOrThrow(rawText: string, providerId: string) {
  const parsed = parseRemoteModelsJson(rawText);
  if (!parsed.ok) {
    const reason =
      parsed.errorKind === RemotePayloadErrorKind.InvalidJson
        ? "response is not valid JSON"
        : "response does not match /v1/models schema";
    throw new ModelsError(
      "model_source",
      `Invalid model list payload for provider "${providerId}": ${reason}`,
    );
  }
  return parsed;
}

interface SafeFetchOutcome {
  readonly response: Response;
  readonly finalUrl: string;
}

/**
 * Perform a GET request with `redirect: "manual"` and allow at most
 * `MAX_SAME_ORIGIN_REDIRECTS` same-origin hops. Cross-origin redirects are
 * always rejected so `x-api-key` and custom auth headers can never leak.
 */
async function fetchSameOriginOnly(
  initialUrl: string,
  headers: Readonly<Record<string, string>>,
  providerId: string,
  timeoutMs: number,
  signal: AbortSignal,
  fetchFn: FetchFunction,
): Promise<SafeFetchOutcome> {
  let currentUrl = initialUrl;

  for (let hop = 0; ; hop += 1) {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    let response: Response;
    try {
      response = await fetchFn(currentUrl, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: requestSignal,
      });
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      const isTimeout = error instanceof Error && error.name === "TimeoutError";
      throw new ModelsError(
        "model_source",
        isTimeout
          ? `Model list request timed out for provider "${providerId}" (${sanitizeUrlForDiagnostics(currentUrl)})`
          : `Network error fetching models for provider "${providerId}" (${sanitizeUrlForDiagnostics(currentUrl)})`,
      );
    }

    if (!REDIRECT_STATUS_CODES.has(response.status)) {
      return { response, finalUrl: currentUrl };
    }

    const location = response.headers.get("location");
    if (!location) {
      throw new ModelsError(
        "model_source",
        `Redirect without Location header for provider "${providerId}" (${sanitizeUrlForDiagnostics(currentUrl)})`,
      );
    }

    let currentParsed: URL;
    let nextParsed: URL;
    try {
      currentParsed = new URL(currentUrl);
      nextParsed = new URL(location, currentParsed);
    } catch {
      throw new ModelsError(
        "model_source",
        `Invalid redirect target for provider "${providerId}" (${sanitizeUrlForDiagnostics(currentUrl)})`,
      );
    }

    if (nextParsed.origin !== currentParsed.origin) {
      throw new ModelsError(
        "model_source",
        `Cross-origin redirect blocked for provider "${providerId}" (${sanitizeUrlForDiagnostics(currentUrl)})`,
      );
    }

    if (hop >= MAX_SAME_ORIGIN_REDIRECTS) {
      throw new ModelsError(
        "model_source",
        `Too many redirects for provider "${providerId}" (${sanitizeUrlForDiagnostics(currentUrl)})`,
      );
    }

    currentUrl = nextParsed.toString();
  }
}

export async function fetchRemoteModels(
  options: FetchRemoteModelsOptions,
): Promise<RemoteFetchResult> {
  const candidateUrls = buildModelsEndpointUrls(options.baseUrl, options.api);
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;

  const lastModifiedHeader = formatEpochMsAsHttpDate(options.lastModified);
  const firstPageHeaders = buildRequestHeaders({
    api: options.api,
    authHeader: options.authHeader,
    force: options.force,
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    ...(options.resolvedHeaders !== undefined ? { resolvedHeaders: options.resolvedHeaders } : {}),
    ...(options.etag !== undefined ? { etag: options.etag } : {}),
    ...(lastModifiedHeader !== undefined ? { lastModified: lastModifiedHeader } : {}),
  });

  const nextPageHeaders = buildRequestHeaders({
    api: options.api,
    authHeader: options.authHeader,
    force: true,
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    ...(options.resolvedHeaders !== undefined ? { resolvedHeaders: options.resolvedHeaders } : {}),
  });

  let lastStatus: number | undefined;
  let lastUrl = candidateUrls[0] ?? options.baseUrl;

  for (let index = 0; index < candidateUrls.length; index += 1) {
    const url = candidateUrls[index];
    if (url === undefined) {
      continue;
    }
    lastUrl = url;

    const { response, finalUrl } = await fetchSameOriginOnly(
      url,
      firstPageHeaders,
      options.providerId,
      timeoutMs,
      options.signal,
      fetchFn,
    );

    const etag = response.headers.get("etag") ?? undefined;
    const lastModified = parseHttpDateToEpochMs(response.headers.get("last-modified"));

    if (response.status === 304) {
      return {
        status: RemoteFetchStatus.NotModified,
        ...(etag !== undefined ? { etag } : {}),
        ...(lastModified !== undefined ? { lastModified } : {}),
      };
    }

    if (response.status === 404 && index + 1 < candidateUrls.length) {
      lastStatus = response.status;
      continue;
    }

    if (!response.ok) {
      lastStatus = response.status;
      throw new ModelsError(
        "model_source",
        `Model list request failed with HTTP ${response.status} for provider "${options.providerId}" (${sanitizeUrlForDiagnostics(finalUrl)})`,
      );
    }

    const firstParsed = parseRemoteModelsOrThrow(await response.text(), options.providerId);
    const allEntries: RemoteModelEntry[] = [...firstParsed.entries];
    let hasMore = firstParsed.hasMore;
    let cursor = firstParsed.lastId;
    let pagesFetched = 1;
    const seenCursors = new Set<string>();

    while (hasMore && cursor !== undefined) {
      if (seenCursors.has(cursor)) {
        throw new ModelsError(
          "model_source",
          `Pagination loop detected for provider "${options.providerId}"`,
        );
      }
      if (pagesFetched >= MAX_PAGINATION_PAGES) {
        throw new ModelsError(
          "model_source",
          `Pagination page limit exceeded for provider "${options.providerId}"`,
        );
      }
      seenCursors.add(cursor);

      const pageUrl = appendQueryParam(finalUrl, "after_id", cursor);
      const nextOutcome = await fetchSameOriginOnly(
        pageUrl,
        nextPageHeaders,
        options.providerId,
        timeoutMs,
        options.signal,
        fetchFn,
      );
      if (!nextOutcome.response.ok) {
        throw new ModelsError(
          "model_source",
          `Model list pagination failed with HTTP ${nextOutcome.response.status} for provider "${options.providerId}" (${sanitizeUrlForDiagnostics(nextOutcome.finalUrl)})`,
        );
      }

      const nextParsed = parseRemoteModelsOrThrow(
        await nextOutcome.response.text(),
        options.providerId,
      );
      allEntries.push(...nextParsed.entries);
      pagesFetched += 1;
      hasMore = nextParsed.hasMore;
      cursor = nextParsed.lastId;
    }

    // Do not reuse page-1 conditional validators for multi-page responses.
    const safeEtag = pagesFetched === 1 ? etag : undefined;
    const safeLastModified = pagesFetched === 1 ? lastModified : undefined;

    return {
      status: RemoteFetchStatus.Ok,
      entries: allEntries,
      ...(safeEtag !== undefined ? { etag: safeEtag } : {}),
      ...(safeLastModified !== undefined ? { lastModified: safeLastModified } : {}),
    };
  }

  throw new ModelsError(
    "model_source",
    `Model list request failed with HTTP ${lastStatus ?? 404} for provider "${options.providerId}" (${sanitizeUrlForDiagnostics(lastUrl)})`,
  );
}
