import { describe, expect, it } from "vitest";
import {
  ConfigValueKind,
  DEFAULT_ANTHROPIC_VERSION,
  KnownWireApi,
  TemplatePartKind,
} from "./_enums.js";
import {
  appendQueryParam,
  buildModelsEndpointUrls,
  buildRequestHeaders,
  getHeaderEnvVarNames,
  normalizeBaseUrl,
  parseConfigValueReference,
  resolveTemplateParts,
} from "./_url.js";

describe("normalizeBaseUrl & buildModelsEndpointUrls", () => {
  it("strips trailing slashes and appends /models for versioned OpenAI-compatible bases", () => {
    expect(normalizeBaseUrl(" https://openrouter.ai/api/v1/// ")).toBe(
      "https://openrouter.ai/api/v1",
    );
    expect(
      buildModelsEndpointUrls("https://openrouter.ai/api/v1/", KnownWireApi.OpenAICompletions),
    ).toEqual(["https://openrouter.ai/api/v1/models"]);
  });

  it("preserves query parameters when appending /models or pagination cursors", () => {
    expect(
      buildModelsEndpointUrls(
        "https://proxy.example.com/openai/v1/?api-version=2025-01-01",
        KnownWireApi.OpenAICompletions,
      ),
    ).toEqual(["https://proxy.example.com/openai/v1/models?api-version=2025-01-01"]);

    expect(
      appendQueryParam(
        "https://proxy.example.com/v1/models?api-version=2025-01-01",
        "after_id",
        "model-10",
      ),
    ).toBe("https://proxy.example.com/v1/models?api-version=2025-01-01&after_id=model-10");
  });

  it("falls back to /v1/models for unversioned non-Anthropic bases", () => {
    expect(
      buildModelsEndpointUrls("https://gateway.example.com/", KnownWireApi.OpenAICompletions),
    ).toEqual(["https://gateway.example.com/models", "https://gateway.example.com/v1/models"]);
  });

  it("does not double-append /models if baseUrl already ends with /models", () => {
    expect(
      buildModelsEndpointUrls("https://example.com/v1/models/", KnownWireApi.OpenAICompletions),
    ).toEqual(["https://example.com/v1/models"]);
  });

  it("prefers /v1/models with /models fallback for unversioned Anthropic baseUrls", () => {
    expect(
      buildModelsEndpointUrls(
        "https://opencode.ai/inference/go/anthropic?region=us",
        KnownWireApi.AnthropicMessages,
      ),
    ).toEqual([
      "https://opencode.ai/inference/go/anthropic/v1/models?region=us",
      "https://opencode.ai/inference/go/anthropic/models?region=us",
    ]);
  });

  it("uses /models directly for versioned Anthropic baseUrls and handles malformed URLs", () => {
    expect(
      buildModelsEndpointUrls(
        "https://opencode.ai/inference/go/anthropic/v1",
        KnownWireApi.AnthropicMessages,
      ),
    ).toEqual(["https://opencode.ai/inference/go/anthropic/v1/models"]);

    expect(normalizeBaseUrl("not-a-url///")).toBe("not-a-url");
    expect(buildModelsEndpointUrls("not-a-url/v1/", KnownWireApi.OpenAICompletions)).toEqual([
      "not-a-url/v1/models",
    ]);
  });
});

describe("parseConfigValueReference, getHeaderEnvVarNames & resolveTemplateParts", () => {
  it("parses command references starting with !", () => {
    expect(parseConfigValueReference("!op read op://vault/key")).toEqual({
      kind: ConfigValueKind.Command,
      command: "op read op://vault/key",
    });
  });

  it("parses $VAR, ${VAR}, $$, $!, and literal characters", () => {
    const ref = parseConfigValueReference(
      "Bearer $$prefix-$TOKEN-${SECOND_KEY}-$!-$123-${BAD-NAME}-${UNCLOSED",
    );
    expect(ref.kind).toBe(ConfigValueKind.Template);
    if (ref.kind !== ConfigValueKind.Template) return;

    expect(ref.parts).toEqual([
      { kind: TemplatePartKind.Literal, value: "Bearer $prefix-" },
      { kind: TemplatePartKind.Env, name: "TOKEN" },
      { kind: TemplatePartKind.Literal, value: "-" },
      { kind: TemplatePartKind.Env, name: "SECOND_KEY" },
      { kind: TemplatePartKind.Literal, value: "-!-$123-${BAD-NAME}-${UNCLOSED" },
    ]);

    const env = new Map([
      ["TOKEN", "abc"],
      ["SECOND_KEY", "xyz"],
    ]);
    expect(resolveTemplateParts(ref.parts, (name) => env.get(name))).toBe(
      "Bearer $prefix-abc-xyz-!-$123-${BAD-NAME}-${UNCLOSED",
    );
    expect(resolveTemplateParts(ref.parts, () => undefined)).toBeUndefined();
  });

  it("collects unique env variable names from headers without touching !commands", () => {
    expect(
      getHeaderEnvVarNames({
        "X-One": "Bearer $KEY_A",
        "X-Two": "${KEY_A}-${KEY_B}",
        "X-Cmd": "!echo $SHOULD_NOT_BE_READ",
      }),
    ).toEqual(["KEY_A", "KEY_B"]);
  });
});

describe("buildRequestHeaders", () => {
  it("adds Bearer auth and conditional cache headers when not forced", () => {
    const headers = buildRequestHeaders({
      api: KnownWireApi.OpenAICompletions,
      apiKey: "secret-token",
      authHeader: false,
      etag: '"v1"',
      lastModified: "Mon, 14 Dec 2026 00:00:00 GMT",
      force: false,
    });

    expect(headers).toEqual({
      Accept: "application/json",
      "If-None-Match": '"v1"',
      "If-Modified-Since": "Mon, 14 Dec 2026 00:00:00 GMT",
      Authorization: "Bearer secret-token",
    });
  });

  it("omits conditional headers when force is true", () => {
    const headers = buildRequestHeaders({
      api: KnownWireApi.OpenAICompletions,
      apiKey: "secret-token",
      authHeader: false,
      etag: '"v1"',
      lastModified: "Mon, 14 Dec 2026 00:00:00 GMT",
      force: true,
    });

    expect(headers["If-None-Match"]).toBeUndefined();
    expect(headers["If-Modified-Since"]).toBeUndefined();
  });

  it("always sets anthropic-version for Anthropic endpoints even when authHeader is true", () => {
    const anthropicHeaders = buildRequestHeaders({
      api: KnownWireApi.AnthropicMessages,
      apiKey: "ant-key",
      authHeader: false,
      force: false,
    });
    expect(anthropicHeaders).toEqual({
      Accept: "application/json",
      "x-api-key": "ant-key",
      "anthropic-version": DEFAULT_ANTHROPIC_VERSION,
    });

    const bearerOverride = buildRequestHeaders({
      api: KnownWireApi.AnthropicMessages,
      apiKey: "ant-key",
      authHeader: true,
      force: false,
    });
    expect(bearerOverride).toEqual({
      Accept: "application/json",
      Authorization: "Bearer ant-key",
      "anthropic-version": DEFAULT_ANTHROPIC_VERSION,
    });
  });

  it("adds anthropic-version for unauthenticated Anthropic requests and preserves custom headers", () => {
    const headers = buildRequestHeaders({
      api: KnownWireApi.AnthropicMessages,
      resolvedHeaders: {
        accept: "application/vnd.custom+json",
        "X-Custom": "1",
      },
      authHeader: false,
      force: false,
    });

    expect(headers).toEqual({
      accept: "application/vnd.custom+json",
      "X-Custom": "1",
      "anthropic-version": DEFAULT_ANTHROPIC_VERSION,
    });
  });

  it("respects custom Authorization header when authHeader is false", () => {
    const headers = buildRequestHeaders({
      api: KnownWireApi.OpenAICompletions,
      apiKey: "ignored-key",
      resolvedHeaders: { authorization: "Custom raw-token" },
      authHeader: false,
      force: false,
    });

    expect(headers["authorization"]).toBe("Custom raw-token");
    expect(headers["Authorization"]).toBeUndefined();
  });
});
