import { type ModelsRefreshResult, ModelsError, type Provider } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getBuiltinProviderIdSet } from "./_builtin-providers.js";
import { loadEligibleProviderById, loadEligibleProviders } from "./_config-loader.js";
import { createDynamicModelsProvider } from "./_provider-factory.js";

const REFRESH_COMMAND_NAME = "models-refresh";
const MANUAL_REFRESH_TIMEOUT_MS = 30_000;

export interface RefreshCommandContext {
  readonly hasUI: boolean;
  readonly ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
  };
  readonly modelRegistry: {
    refresh(options?: {
      readonly providers?: readonly string[];
      readonly allowNetwork?: boolean;
      readonly force?: boolean;
      readonly signal?: AbortSignal;
    }): Promise<ModelsRefreshResult>;
    getAll(): ReadonlyArray<{ readonly provider: string; readonly id: string }>;
  };
}

export interface DynamicModelsExtensionHost {
  registerProvider(provider: Provider): void;
  unregisterProvider(providerName: string): void;
  registerCommand(
    name: string,
    options: {
      readonly description: string;
      readonly handler: (args: string, ctx: RefreshCommandContext) => Promise<void>;
    },
  ): void;
  on(event: "session_shutdown", handler: () => void): void;
}

function parseTargetProviders(
  rawArgs: string,
  registeredIds: readonly string[],
): { readonly valid: readonly string[]; readonly unknown: readonly string[] } {
  const requested = rawArgs
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (requested.length === 0) {
    return { valid: registeredIds, unknown: [] };
  }

  const registeredSet = new Set(registeredIds);
  const valid: string[] = [];
  const unknown: string[] = [];

  for (const id of requested) {
    if (registeredSet.has(id)) {
      if (!valid.includes(id)) {
        valid.push(id);
      }
    } else if (!unknown.includes(id)) {
      unknown.push(id);
    }
  }

  return { valid, unknown };
}

/**
 * Project any refresh failure into a static, sanitized diagnostic message for UI
 * notifications so upstream `!command` arguments, tokens, or raw error bodies
 * can never be surfaced to the user or logs.
 */
export function formatSafeRefreshError(error: Error): string {
  if (error instanceof ModelsError) {
    if (error.code === "auth") {
      return "authentication or header resolution failed";
    }
    if (error.code === "oauth") {
      return "OAuth token refresh failed";
    }
    const httpMatch = error.message.match(/HTTP (\d{3})/);
    if (httpMatch?.[1]) {
      return `HTTP ${httpMatch[1]}`;
    }
    if (error.message.includes("timed out")) {
      return "request timed out";
    }
    if (error.message.includes("Cross-origin redirect")) {
      return "cross-origin redirect blocked";
    }
    if (error.message.includes("redirect") || error.message.includes("Redirect")) {
      return "redirect error";
    }
    if (error.message.includes("Pagination")) {
      return "pagination error";
    }
    if (error.message.includes("Invalid model list payload")) {
      return "invalid /v1/models payload";
    }
    if (error.message.includes("Network error")) {
      return "network error";
    }
    return "model catalog refresh failed";
  }

  return "refresh failed";
}

export function registerDynamicModelsExtension(
  host: DynamicModelsExtensionHost,
  resolveAgentDir: () => string = getAgentDir,
): void {
  const builtinProviderIds = getBuiltinProviderIdSet();
  const registeredIds = new Set<string>();

  const syncRegisteredProviders = (): {
    readonly ids: readonly string[];
    readonly changed: boolean;
  } => {
    const agentDir = resolveAgentDir();
    const eligibleProviders = loadEligibleProviders(agentDir, builtinProviderIds);
    const eligibleSet = new Set(eligibleProviders.map((entry) => entry.id));
    let changed = false;

    for (const existingId of [...registeredIds]) {
      if (!eligibleSet.has(existingId)) {
        host.unregisterProvider(existingId);
        registeredIds.delete(existingId);
        changed = true;
      }
    }

    for (const providerConfig of eligibleProviders) {
      if (registeredIds.has(providerConfig.id)) {
        continue;
      }
      const providerId = providerConfig.id;
      host.registerProvider(
        createDynamicModelsProvider(providerConfig, {
          loadCurrentConfig: () =>
            loadEligibleProviderById(resolveAgentDir(), providerId, builtinProviderIds),
        }),
      );
      registeredIds.add(providerId);
      changed = true;
    }

    return { ids: [...registeredIds], changed };
  };

  syncRegisteredProviders();

  host.on("session_shutdown", () => {
    for (const id of [...registeredIds]) {
      host.unregisterProvider(id);
      registeredIds.delete(id);
    }
  });

  host.registerCommand(REFRESH_COMMAND_NAME, {
    description:
      "Refresh dynamic /v1/models catalogs for custom models.json providers (optional: provider IDs)",
    handler: async (args, ctx) => {
      const { ids: currentRegistered, changed } = syncRegisteredProviders();

      if (currentRegistered.length === 0) {
        if (ctx.hasUI) {
          ctx.ui.notify(
            'No dynamic providers registered. Add a custom provider with "baseUrl" and omit "models" in models.json.',
            "info",
          );
        }
        return;
      }

      const { valid, unknown } = parseTargetProviders(args, currentRegistered);
      if (unknown.length > 0 && valid.length === 0) {
        if (ctx.hasUI) {
          ctx.ui.notify(
            `Unknown dynamic provider(s): ${unknown.join(", ")}. Registered: ${currentRegistered.join(", ")}.`,
            "warning",
          );
        }
        return;
      }

      const refreshSignal = AbortSignal.timeout(MANUAL_REFRESH_TIMEOUT_MS);
      if (changed) {
        // Pi 1.10.0's registerProvider/unregisterProvider fires an unawaited offline
        // `refresh({ allowNetwork: false })` that calls `rebuildProviders()`. Settle an
        // offline pass first so it cannot abort the subsequent forced network refresh.
        await ctx.modelRegistry.refresh({
          allowNetwork: false,
          signal: refreshSignal,
        });
      }

      const result = await ctx.modelRegistry.refresh({
        providers: valid,
        allowNetwork: true,
        force: true,
        signal: refreshSignal,
      });

      if (!ctx.hasUI) {
        return;
      }

      if (result.aborted) {
        ctx.ui.notify("Dynamic model refresh was cancelled.", "warning");
        return;
      }

      const summaryParts: string[] = [];
      for (const providerId of valid) {
        const error = result.errors.get(providerId);
        if (error !== undefined) {
          summaryParts.push(`${providerId}: failed (${formatSafeRefreshError(error)})`);
        } else {
          const count = ctx.modelRegistry
            .getAll()
            .filter((model) => model.provider === providerId).length;
          summaryParts.push(`${providerId}: ${count} models`);
        }
      }

      if (unknown.length > 0) {
        summaryParts.push(`ignored unknown: ${unknown.join(", ")}`);
      }

      const level = result.errors.size > 0 ? "warning" : "info";
      ctx.ui.notify(`Models refreshed — ${summaryParts.join("; ")}`, level);
    },
  });
}
