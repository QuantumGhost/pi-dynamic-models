import {
  ConfigValueKind,
  DEFAULT_ANTHROPIC_VERSION,
  KnownWireApi,
  TemplatePartKind,
} from "./_enums.js";

const VERSIONED_PATH_SUFFIX_RE = /\/v\d+[a-z0-9-]*$/i;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;

export interface LiteralTemplatePart {
  readonly kind: TemplatePartKind.Literal;
  readonly value: string;
}

export interface EnvTemplatePart {
  readonly kind: TemplatePartKind.Env;
  readonly name: string;
}

export type TemplatePart = LiteralTemplatePart | EnvTemplatePart;

export type ConfigValueReference =
  | { readonly kind: ConfigValueKind.Command; readonly command: string }
  | { readonly kind: ConfigValueKind.Template; readonly parts: readonly TemplatePart[] };

export function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  try {
    const parsed = new URL(trimmed);
    const cleanedPath = parsed.pathname.replace(/\/+$/, "");
    parsed.pathname = cleanedPath.length > 0 ? cleanedPath : "/";
    parsed.hash = "";
    const formatted = parsed.toString();
    return cleanedPath.length === 0 && !parsed.search ? formatted.replace(/\/$/, "") : formatted;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

function appendEndpointPath(baseUrl: string, suffix: string): string {
  try {
    const parsed = new URL(baseUrl);
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    parsed.pathname = `${cleanPath}${suffix}`;
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return `${baseUrl.replace(/\/+$/, "")}${suffix}`;
  }
}

/**
 * Append or replace a query parameter on a URL cleanly.
 */
export function appendQueryParam(rawUrl: string, name: string, value: string): string {
  const parsed = new URL(rawUrl);
  parsed.searchParams.set(name, value);
  return parsed.toString();
}

function extractPathWithoutTrailingSlashes(baseUrl: string): string {
  try {
    return new URL(baseUrl).pathname.replace(/\/+$/, "");
  } catch {
    return baseUrl.replace(/\/+$/, "");
  }
}

/**
 * Build candidate `/models` endpoint URLs in preference order for a provider `baseUrl` and wire `api`,
 * preserving any query string parameters declared on `baseUrl`.
 * - Versioned bases (e.g. `https://openrouter.ai/api/v1`, `https://.../openai/v1`) -> `<base>/models`
 * - Unversioned Anthropic bases (e.g. `https://opencode.ai/inference/go/anthropic`) -> `<base>/v1/models`, then `<base>/models`
 * - Unversioned non-Anthropic bases (e.g. `https://proxy.example.com`) -> `<base>/models`, then `<base>/v1/models`
 */
export function buildModelsEndpointUrls(baseUrl: string, api: string): readonly string[] {
  const normalized = normalizeBaseUrl(baseUrl);
  const pathname = extractPathWithoutTrailingSlashes(normalized);

  if (pathname.endsWith("/models")) {
    return [normalized];
  }

  const hasVersionSuffix = VERSIONED_PATH_SUFFIX_RE.test(pathname);
  if (hasVersionSuffix) {
    return [appendEndpointPath(normalized, "/models")];
  }

  if (api === KnownWireApi.AnthropicMessages) {
    return [
      appendEndpointPath(normalized, "/v1/models"),
      appendEndpointPath(normalized, "/models"),
    ];
  }

  return [appendEndpointPath(normalized, "/models"), appendEndpointPath(normalized, "/v1/models")];
}

function pushLiteral(parts: TemplatePart[], value: string): void {
  if (value.length === 0) {
    return;
  }
  const previous = parts[parts.length - 1];
  if (previous?.kind === TemplatePartKind.Literal) {
    parts[parts.length - 1] = {
      kind: TemplatePartKind.Literal,
      value: previous.value + value,
    };
    return;
  }
  parts.push({ kind: TemplatePartKind.Literal, value });
}

/**
 * Parse a Pi config value template supporting:
 * - `!command` shell execution
 * - `$VAR` and `${VAR}` environment variable interpolation
 * - `$$` and `$!` escape sequences
 */
export function parseConfigValueReference(raw: string): ConfigValueReference {
  if (raw.startsWith("!")) {
    return { kind: ConfigValueKind.Command, command: raw.slice(1) };
  }

  const parts: TemplatePart[] = [];
  let index = 0;

  while (index < raw.length) {
    const dollarIndex = raw.indexOf("$", index);
    if (dollarIndex < 0) {
      pushLiteral(parts, raw.slice(index));
      break;
    }

    pushLiteral(parts, raw.slice(index, dollarIndex));
    const nextChar = raw[dollarIndex + 1];

    if (nextChar === "$" || nextChar === "!") {
      pushLiteral(parts, nextChar);
      index = dollarIndex + 2;
      continue;
    }

    if (nextChar === "{") {
      const closeIndex = raw.indexOf("}", dollarIndex + 2);
      if (closeIndex < 0) {
        pushLiteral(parts, "$");
        index = dollarIndex + 1;
        continue;
      }
      const varName = raw.slice(dollarIndex + 2, closeIndex);
      if (ENV_VAR_NAME_RE.test(varName)) {
        parts.push({ kind: TemplatePartKind.Env, name: varName });
      } else {
        pushLiteral(parts, raw.slice(dollarIndex, closeIndex + 1));
      }
      index = closeIndex + 1;
      continue;
    }

    const envMatch = raw.slice(dollarIndex + 1).match(ENV_VAR_NAME_PREFIX_RE);
    if (envMatch?.[0]) {
      parts.push({ kind: TemplatePartKind.Env, name: envMatch[0] });
      index = dollarIndex + 1 + envMatch[0].length;
      continue;
    }

    pushLiteral(parts, "$");
    index = dollarIndex + 1;
  }

  return { kind: ConfigValueKind.Template, parts };
}

/**
 * Collect unique environment variable names referenced across configured headers
 * without executing any `!command` entries.
 */
export function getHeaderEnvVarNames(headers: Readonly<Record<string, string>>): readonly string[] {
  const names = new Set<string>();
  for (const rawValue of Object.values(headers)) {
    const reference = parseConfigValueReference(rawValue);
    if (reference.kind !== ConfigValueKind.Template) {
      continue;
    }
    for (const part of reference.parts) {
      if (part.kind === TemplatePartKind.Env) {
        names.add(part.name);
      }
    }
  }
  return [...names];
}

export function resolveTemplateParts(
  parts: readonly TemplatePart[],
  lookupEnv: (name: string) => string | undefined,
): string | undefined {
  let result = "";
  for (const part of parts) {
    if (part.kind === TemplatePartKind.Literal) {
      result += part.value;
      continue;
    }
    const envVal = lookupEnv(part.name);
    if (envVal === undefined || envVal.length === 0) {
      return undefined;
    }
    result += envVal;
  }
  return result;
}

export interface BuildRequestHeadersInput {
  readonly api: string;
  readonly apiKey?: string;
  readonly resolvedHeaders?: Readonly<Record<string, string>>;
  readonly authHeader: boolean;
  readonly etag?: string;
  readonly lastModified?: string;
  readonly force: boolean;
}

function setHeaderCaseInsensitive(
  target: Record<string, string>,
  name: string,
  value: string,
): void {
  const lower = name.toLowerCase();
  for (const existing of Object.keys(target)) {
    if (existing.toLowerCase() === lower) {
      delete target[existing];
    }
  }
  target[name] = value;
}

function hasHeaderCaseInsensitive(target: Readonly<Record<string, string>>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(target).some((key) => key.toLowerCase() === lower);
}

/**
 * Construct HTTP request headers for `/v1/models` without leaking secrets into logs.
 */
export function buildRequestHeaders(input: BuildRequestHeadersInput): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };

  if (!input.force) {
    if (input.etag) {
      setHeaderCaseInsensitive(headers, "If-None-Match", input.etag);
    }
    if (input.lastModified) {
      setHeaderCaseInsensitive(headers, "If-Modified-Since", input.lastModified);
    }
  }

  if (input.resolvedHeaders) {
    for (const [name, value] of Object.entries(input.resolvedHeaders)) {
      setHeaderCaseInsensitive(headers, name, value);
    }
  }

  if (input.apiKey) {
    if (input.authHeader) {
      setHeaderCaseInsensitive(headers, "Authorization", `Bearer ${input.apiKey}`);
    } else if (input.api === KnownWireApi.AnthropicMessages) {
      if (!hasHeaderCaseInsensitive(headers, "x-api-key")) {
        setHeaderCaseInsensitive(headers, "x-api-key", input.apiKey);
      }
    } else if (!hasHeaderCaseInsensitive(headers, "authorization")) {
      setHeaderCaseInsensitive(headers, "Authorization", `Bearer ${input.apiKey}`);
    }
  }

  if (
    input.api === KnownWireApi.AnthropicMessages &&
    !hasHeaderCaseInsensitive(headers, "anthropic-version")
  ) {
    setHeaderCaseInsensitive(headers, "anthropic-version", DEFAULT_ANTHROPIC_VERSION);
  }

  return headers;
}
