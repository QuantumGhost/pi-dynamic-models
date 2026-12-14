import {
  type Api,
  type AuthContext,
  type Credential,
  type FetchFunction,
  isModelType,
  type Model,
  ModelsError,
  type ModelsStoreEntry,
  type Provider,
  type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import {
  type BuiltinCatalogIndex,
  type EligibleProviderConfig,
  getHeaderEnvVarNames,
  mapRemoteModelsWithFallbacks,
  normalizeBaseUrl,
} from "../core/index.js";
import { streamSimpleWithApi, streamWithApi } from "./_api-streams.js";
import { getBuiltinCatalogIndex } from "./_builtin-providers.js";
import type { FallbackDiagnosticsStore } from "./_fallback-diagnostics.js";
import { fetchRemoteModels, RemoteFetchStatus } from "./_http-client.js";
import { type CommandExecutor, resolveConfiguredHeaders } from "./_value-resolver.js";

export interface DynamicProviderDependencies {
  readonly loadCurrentConfig?: () => EligibleProviderConfig | undefined;
  readonly builtinCatalog?: BuiltinCatalogIndex;
  readonly diagnostics?: FallbackDiagnosticsStore;
  readonly fetchFn?: FetchFunction;
  readonly executeCommand?: CommandExecutor;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

function extractCredentialApiKey(credential: Credential | undefined): string | undefined {
  if (credential === undefined) {
    return undefined;
  }
  return credential.type === "oauth" ? credential.access : credential.key;
}

function extractCredentialEnv(
  credential: Credential | undefined,
): Readonly<Record<string, string>> | undefined {
  if (credential === undefined || credential.type !== "api_key") {
    return undefined;
  }
  return credential.env;
}

interface StoredRestoreResult {
  readonly models: readonly Model<Api>[];
  readonly matchesSource: boolean;
}

/**
 * Restore stored chat models only when they belong to the same provider, wire `api`,
 * and normalized `baseUrl`. If the user changed `baseUrl` or `api`, ignore stale
 * cached models and conditional validators (`etag` / `lastModified`).
 */
function restoreStoredChatModels(
  stored: Readonly<ModelsStoreEntry>,
  providerId: string,
  effectiveBaseUrl: string,
  expectedApi: Api,
): StoredRestoreResult {
  const restored: Model<Api>[] = [];
  let sawAnyProviderChatModel = false;

  for (const entry of stored.models) {
    if (!isModelType(entry, "chat") || entry.provider !== providerId) {
      continue;
    }
    sawAnyProviderChatModel = true;
    if (entry.api !== expectedApi || normalizeBaseUrl(entry.baseUrl) !== effectiveBaseUrl) {
      return { models: [], matchesSource: false };
    }
    restored.push(entry);
  }

  return {
    models: restored,
    matchesSource: sawAnyProviderChatModel && restored.length > 0,
  };
}

function hasNonEmptyHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): headers is Readonly<Record<string, string>> {
  return headers !== undefined && Object.keys(headers).length > 0;
}

async function areHeaderEnvVarsPresent(
  headers: Readonly<Record<string, string>>,
  ctx: AuthContext,
): Promise<boolean> {
  for (const envName of getHeaderEnvVarNames(headers)) {
    if ((await ctx.env(envName)) === undefined) {
      return false;
    }
  }
  return true;
}

/**
 * Create a native Pi `Provider` backed by `/v1/models` discovery and Pi's
 * built-in two-phase `refreshModels(context)` + `models-store.json` lifecycle.
 *
 * Register via `pi.registerProvider(provider)` so Pi's `composeModelProvider()`
 * automatically layers `models.json` (`baseUrl`, `apiKey`, `headers`, `authHeader`,
 * `compat`, `modelOverrides`) and `auth.json` credentials on top.
 */
export function createDynamicModelsProvider(
  initialConfig: EligibleProviderConfig,
  deps: DynamicProviderDependencies = {},
): Provider<Api> {
  let models: readonly Model<Api>[] = [];
  const now = deps.now ?? (() => Date.now());
  const readActiveConfig = deps.loadCurrentConfig ?? (() => initialConfig);

  return {
    id: initialConfig.id,
    name: initialConfig.name,
    baseUrl: initialConfig.baseUrl,
    auth: {
      apiKey: {
        name: `${initialConfig.name} API key`,
        login: async (interaction) => ({
          type: "api_key",
          key: await interaction.prompt({
            type: "secret",
            message: `Enter API key for ${initialConfig.name}`,
          }),
        }),
        check: async ({ ctx, credential }) => {
          if (credential?.key) {
            return { type: "api_key", source: "stored credential" };
          }
          const activeConfig = readActiveConfig();
          if (activeConfig === undefined || !hasNonEmptyHeaders(activeConfig.headers)) {
            return undefined;
          }
          const ready = await areHeaderEnvVarsPresent(activeConfig.headers, ctx);
          return ready ? { type: "api_key", source: "configured headers" } : undefined;
        },
        resolve: async ({ ctx, credential }) => {
          if (credential?.key) {
            return {
              auth: { apiKey: credential.key },
              ...(credential.env !== undefined ? { env: credential.env } : {}),
              source: "stored credential",
            };
          }
          const activeConfig = readActiveConfig();
          if (activeConfig === undefined || !hasNonEmptyHeaders(activeConfig.headers)) {
            return undefined;
          }
          const ready = await areHeaderEnvVarsPresent(activeConfig.headers, ctx);
          return ready ? { auth: {}, source: "configured headers" } : undefined;
        },
      },
    },
    getModels: () => models,
    refreshModels: async (context: RefreshModelsContext): Promise<void> => {
      // Always re-read live models.json so hot-reloaded opt-outs, baseUrl, api,
      // headers, and authHeader are atomically consistent with the latest config.
      const activeConfig = readActiveConfig();
      if (activeConfig === undefined) {
        const published = await context.publish({
          persist: null,
          update: () => {
            models = [];
          },
        });
        if (published) {
          deps.diagnostics?.clearProvider(initialConfig.id);
        }
        return;
      }

      const effectiveBaseUrl = normalizeBaseUrl(activeConfig.baseUrl);
      let restoredModels: readonly Model<Api>[] = [];
      let cacheMatchesSource = false;

      if (context.stored !== undefined) {
        const restoreResult = restoreStoredChatModels(
          context.stored,
          activeConfig.id,
          effectiveBaseUrl,
          activeConfig.api,
        );
        restoredModels = restoreResult.models;
        cacheMatchesSource = restoreResult.matchesSource;
        const published = await context.publish({
          update: () => {
            models = restoredModels;
          },
        });
        if (!published) {
          return;
        }
        if (!restoreResult.matchesSource) {
          deps.diagnostics?.clearProvider(activeConfig.id);
        } else {
          deps.diagnostics?.applyOverrides(activeConfig.id, activeConfig.overriddenFieldsByModel);
        }
      } else {
        deps.diagnostics?.applyOverrides(activeConfig.id, activeConfig.overriddenFieldsByModel);
      }

      if (!context.allowNetwork || context.signal.aborted) {
        return;
      }

      const apiKey = extractCredentialApiKey(context.credential);
      const credentialEnv = extractCredentialEnv(context.credential);
      const resolvedHeaders = await resolveConfiguredHeaders(
        activeConfig.headers,
        activeConfig.id,
        {
          signal: context.signal,
          ...(credentialEnv !== undefined ? { env: credentialEnv } : {}),
          ...(deps.executeCommand !== undefined ? { executeCommand: deps.executeCommand } : {}),
        },
      );

      if (context.signal.aborted) {
        return;
      }

      const fetchResult = await fetchRemoteModels({
        providerId: activeConfig.id,
        baseUrl: effectiveBaseUrl,
        api: activeConfig.api,
        authHeader: activeConfig.authHeader,
        signal: context.signal,
        force: context.force === true || !cacheMatchesSource,
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(resolvedHeaders !== undefined ? { resolvedHeaders } : {}),
        ...(cacheMatchesSource && context.stored?.etag !== undefined
          ? { etag: context.stored.etag }
          : {}),
        ...(cacheMatchesSource && context.stored?.lastModified !== undefined
          ? { lastModified: context.stored.lastModified }
          : {}),
        ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
        ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
      });

      if (context.signal.aborted) {
        return;
      }

      if (fetchResult.status === RemoteFetchStatus.NotModified) {
        if (restoredModels.length === 0) {
          throw new ModelsError(
            "model_source",
            `Unexpected HTTP 304 without cached models for provider "${activeConfig.id}"`,
          );
        }
        const etag = fetchResult.etag ?? context.stored?.etag;
        const lastModified = fetchResult.lastModified ?? context.stored?.lastModified;
        const published = await context.publish({
          persist: {
            models: restoredModels,
            checkedAt: now(),
            ...(etag !== undefined ? { etag } : {}),
            ...(lastModified !== undefined ? { lastModified } : {}),
          },
          update: () => {
            models = restoredModels;
          },
        });
        if (published) {
          deps.diagnostics?.applyOverrides(activeConfig.id, activeConfig.overriddenFieldsByModel);
        }
        return;
      }

      const builtinCatalog = deps.builtinCatalog ?? getBuiltinCatalogIndex();
      const mapped = mapRemoteModelsWithFallbacks(fetchResult.entries, {
        providerId: activeConfig.id,
        baseUrl: effectiveBaseUrl,
        api: activeConfig.api,
        builtinCatalog,
        ...(activeConfig.overriddenFieldsByModel !== undefined
          ? { overriddenFieldsByModel: activeConfig.overriddenFieldsByModel }
          : {}),
      });

      if (context.signal.aborted) {
        return;
      }

      const published = await context.publish({
        persist: {
          models: mapped.models,
          checkedAt: now(),
          ...(fetchResult.etag !== undefined ? { etag: fetchResult.etag } : {}),
          ...(fetchResult.lastModified !== undefined
            ? { lastModified: fetchResult.lastModified }
            : {}),
        },
        update: () => {
          models = mapped.models;
        },
      });
      if (published) {
        deps.diagnostics?.recordLiveRefresh(
          activeConfig.id,
          mapped.rawFallbacks,
          activeConfig.overriddenFieldsByModel,
        );
      }
    },
    stream: (model, context, options) => streamWithApi(model, context, options),
    streamSimple: (model, context, options) => streamSimpleWithApi(model, context, options),
  };
}
