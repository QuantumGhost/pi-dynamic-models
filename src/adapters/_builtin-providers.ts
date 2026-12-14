import { isModelType } from "@earendil-works/pi-ai";
import {
  type BuiltinProvider,
  getAllBuiltinModels,
  getBuiltinProviders,
} from "@earendil-works/pi-ai/providers/all";
import {
  type BuiltinCatalogIndex,
  type BuiltinModelSnapshot,
  type BuiltinNonChatSnapshot,
  createBuiltinCatalogIndex,
} from "../core/index.js";

/**
 * Extension-provided built-in provider not listed in `getBuiltinProviders()` that
 * must never be shadowed by this extension.
 */
const EXTRA_BUILTIN_PROVIDER_IDS = ["llama.cpp"] as const;

const PREFERRED_CATALOG_PROVIDER_ORDER: readonly string[] = [
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "xai",
  "mistral",
  "moonshotai",
  "minimax",
  "zai",
  "openrouter",
  "opencode-go",
];

let cachedCatalogIndex: BuiltinCatalogIndex | undefined;

export function getBuiltinProviderIdSet(): ReadonlySet<string> {
  return new Set<string>([...getBuiltinProviders(), ...EXTRA_BUILTIN_PROVIDER_IDS]);
}

function orderedBuiltinProviders(): readonly BuiltinProvider[] {
  const all = getBuiltinProviders();
  const priority = new Map(PREFERRED_CATALOG_PROVIDER_ORDER.map((id, idx) => [id, idx]));
  return [...all].sort((a, b) => {
    const pa = priority.get(a) ?? Number.MAX_SAFE_INTEGER;
    const pb = priority.get(b) ?? Number.MAX_SAFE_INTEGER;
    return pa - pb;
  });
}

export function getBuiltinCatalogIndex(): BuiltinCatalogIndex {
  if (cachedCatalogIndex !== undefined) {
    return cachedCatalogIndex;
  }

  const chatSnapshots: BuiltinModelSnapshot[] = [];
  const nonChatSnapshots: BuiltinNonChatSnapshot[] = [];

  for (const provider of orderedBuiltinProviders()) {
    for (const model of getAllBuiltinModels(provider)) {
      if (isModelType(model, "chat")) {
        chatSnapshots.push({
          id: model.id,
          name: model.name,
          provider,
          baseUrl: model.baseUrl,
          reasoning: model.reasoning,
          ...(model.thinkingLevelMap !== undefined
            ? { thinkingLevelMap: model.thinkingLevelMap }
            : {}),
          input: model.input,
          cost: model.cost,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
        });
      } else {
        nonChatSnapshots.push({
          id: model.id,
          provider,
          baseUrl: model.baseUrl,
        });
      }
    }
  }

  cachedCatalogIndex = createBuiltinCatalogIndex(chatSnapshots, nonChatSnapshots);
  return cachedCatalogIndex;
}
