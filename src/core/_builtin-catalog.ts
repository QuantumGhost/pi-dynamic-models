import type { ModelCost, ModelInputModality, ThinkingLevelMap } from "@earendil-works/pi-ai";

export interface BuiltinModelSnapshot {
  readonly id: string;
  readonly name: string;
  readonly provider?: string;
  readonly baseUrl?: string;
  readonly reasoning: boolean;
  readonly thinkingLevelMap?: ThinkingLevelMap;
  readonly input: readonly ModelInputModality[];
  readonly cost: ModelCost;
  readonly contextWindow: number;
  readonly maxTokens: number;
}

export interface BuiltinNonChatSnapshot {
  readonly id: string;
  readonly provider?: string;
  readonly baseUrl?: string;
}

interface ProviderHostRule {
  readonly provider: string;
  readonly host: string;
  readonly pathPrefix: string;
}

const ROUTING_SUFFIX_RE = /:(?:free|extended|nitro|floor|online|exacto|thinking)$/i;
const TRAILING_TAG_RE = /-(?:free|preview|latest|\d{8}|\d{4}-\d{2}-\d{2})$/i;

function normalizePathPrefix(pathname: string): string {
  const cleaned = pathname.toLowerCase().replace(/\/+$/, "");
  return cleaned === "/" ? "" : cleaned;
}

function longestCommonPathPrefix(paths: readonly string[]): string {
  const splitPaths = paths.map((p) => p.split("/").filter((seg) => seg.length > 0));
  const first = splitPaths[0];
  if (first === undefined || first.length === 0) {
    return "";
  }
  const common: string[] = [];
  for (let i = 0; i < first.length; i += 1) {
    const segment = first[i];
    if (segment !== undefined && splitPaths.every((parts) => parts[i] === segment)) {
      common.push(segment);
    } else {
      break;
    }
  }
  return common.length > 0 ? `/${common.join("/")}` : "";
}

/**
 * Dynamically derive `(host, pathPrefix) -> providerId` matching rules from the
 * `baseUrl` values present on Pi's built-in model catalog.
 * - Exclusive hosts (owned by one built-in provider, e.g. `openrouter.ai`) allow
 *   subdomain and host-level matching.
 * - Shared hosts (e.g. `opencode.ai` shared by `opencode` and `opencode-go`) match
 *   by longest path prefix so `/inference/go/...` cleanly resolves to `opencode-go`.
 */
function buildHostRules(
  models: readonly BuiltinModelSnapshot[],
  nonChatModels: readonly BuiltinNonChatSnapshot[],
): readonly ProviderHostRule[] {
  const pathsByProviderHost = new Map<
    string,
    { provider: string; host: string; paths: Set<string> }
  >();
  const providersPerHost = new Map<string, Set<string>>();

  const recordBaseUrl = (provider: string | undefined, baseUrl: string | undefined): void => {
    if (provider === undefined || baseUrl === undefined) {
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      return;
    }
    const host = parsed.hostname.toLowerCase();
    const pathPrefix = normalizePathPrefix(parsed.pathname);

    const key = `${provider}\0${host}`;
    let entry = pathsByProviderHost.get(key);
    if (entry === undefined) {
      entry = { provider, host, paths: new Set<string>() };
      pathsByProviderHost.set(key, entry);
    }
    entry.paths.add(pathPrefix);

    const hostProviders = providersPerHost.get(host) ?? new Set<string>();
    hostProviders.add(provider);
    providersPerHost.set(host, hostProviders);
  };

  for (const model of models) {
    recordBaseUrl(model.provider, model.baseUrl);
  }
  for (const model of nonChatModels) {
    recordBaseUrl(model.provider, model.baseUrl);
  }

  const dedup = new Map<string, ProviderHostRule>();
  for (const { provider, host, paths } of pathsByProviderHost.values()) {
    const pathList = [...paths];
    const addRule = (pathPrefix: string): void => {
      const ruleKey = `${host}\0${pathPrefix}`;
      if (!dedup.has(ruleKey)) {
        dedup.set(ruleKey, { provider, host, pathPrefix });
      }
    };

    for (const pathPrefix of pathList) {
      addRule(pathPrefix);
    }
    if (pathList.length >= 2) {
      const common = longestCommonPathPrefix(pathList);
      if (common.length > 0) {
        addRule(common);
      }
    }
    if (providersPerHost.get(host)?.size === 1) {
      addRule("");
    }
  }

  return [...dedup.values()].sort(
    (a, b) => b.pathPrefix.length - a.pathPrefix.length || b.host.length - a.host.length,
  );
}

function matchProviderFromHostRules(
  baseUrl: string,
  rules: readonly ProviderHostRule[],
): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return undefined;
  }
  const hostname = parsed.hostname.toLowerCase();
  const pathname = normalizePathPrefix(parsed.pathname);

  for (const rule of rules) {
    const hostMatch = hostname === rule.host || hostname.endsWith(`.${rule.host}`);
    if (!hostMatch) {
      continue;
    }
    if (
      rule.pathPrefix.length === 0 ||
      pathname === rule.pathPrefix ||
      pathname.startsWith(`${rule.pathPrefix}/`)
    ) {
      return rule.provider;
    }
  }
  return undefined;
}

function stripVendorPrefix(id: string): string {
  const slashIndex = id.lastIndexOf("/");
  return slashIndex >= 0 ? id.slice(slashIndex + 1) : id;
}

function normalizeSeparator(id: string): string {
  return id.replace(/(\d)\.(\d)/g, "$1-$2");
}

function candidateKeysFor(rawId: string): readonly string[] {
  const lower = rawId.trim().toLowerCase();
  if (lower.length === 0) {
    return [];
  }

  const withoutRouting = lower.replace(ROUTING_SUFFIX_RE, "");
  const bare = stripVendorPrefix(withoutRouting);
  const bareNormalized = normalizeSeparator(bare);
  const bareWithoutTag = bare.replace(TRAILING_TAG_RE, "");
  const bareNormalizedWithoutTag = bareNormalized.replace(TRAILING_TAG_RE, "");

  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const key of [
    lower,
    withoutRouting,
    bare,
    bareNormalized,
    bareWithoutTag,
    bareNormalizedWithoutTag,
  ]) {
    if (key.length > 0 && !seen.has(key)) {
      seen.add(key);
      ordered.push(key);
    }
  }
  return ordered;
}

interface CatalogMaps {
  readonly exactMap: Map<string, BuiltinModelSnapshot>;
  readonly bareMap: Map<string, BuiltinModelSnapshot>;
  readonly normalizedMap: Map<string, BuiltinModelSnapshot>;
}

function buildCatalogMaps(models: readonly BuiltinModelSnapshot[]): CatalogMaps {
  const exactMap = new Map<string, BuiltinModelSnapshot>();
  const bareMap = new Map<string, BuiltinModelSnapshot>();
  const normalizedMap = new Map<string, BuiltinModelSnapshot>();

  for (const model of models) {
    const lower = model.id.trim().toLowerCase();
    if (!exactMap.has(lower)) {
      exactMap.set(lower, model);
    }

    const bare = stripVendorPrefix(lower.replace(ROUTING_SUFFIX_RE, ""));
    if (!bareMap.has(bare)) {
      bareMap.set(bare, model);
    }

    const normalized = normalizeSeparator(bare);
    if (!normalizedMap.has(normalized)) {
      normalizedMap.set(normalized, model);
    }
    const strippedTag = normalized.replace(TRAILING_TAG_RE, "");
    if (strippedTag.length > 0 && !normalizedMap.has(strippedTag)) {
      normalizedMap.set(strippedTag, model);
    }
  }

  return { exactMap, bareMap, normalizedMap };
}

function lookupInMaps(
  maps: CatalogMaps,
  lookupIds: readonly string[],
): BuiltinModelSnapshot | undefined {
  for (const id of lookupIds) {
    const lower = id.trim().toLowerCase();
    const exact = maps.exactMap.get(lower);
    if (exact !== undefined) {
      return exact;
    }
  }

  for (const id of lookupIds) {
    for (const candidate of candidateKeysFor(id)) {
      const fromExact = maps.exactMap.get(candidate);
      if (fromExact !== undefined) {
        return fromExact;
      }
      const fromBare = maps.bareMap.get(candidate);
      if (fromBare !== undefined) {
        return fromBare;
      }
    }
  }

  for (const id of lookupIds) {
    for (const candidate of candidateKeysFor(id)) {
      const fromNormalized = maps.normalizedMap.get(candidate);
      if (fromNormalized !== undefined) {
        return fromNormalized;
      }
    }
  }

  return undefined;
}

export interface BuiltinCatalogIndex {
  inferProviderFromBaseUrl(baseUrl: string): string | undefined;
  findMatch(
    modelId: string,
    canonicalIds?: readonly string[],
    preferredProvider?: string,
  ): BuiltinModelSnapshot | undefined;
  isKnownNonChatModel(
    modelId: string,
    canonicalIds?: readonly string[],
    preferredProvider?: string,
  ): boolean;
}

/**
 * Build a pure normalized lookup index over Pi's built-in chat models (and known
 * non-chat models such as classifiers/image generators) so gateways returning minimal
 * `/v1/models` payloads can inherit accurate metadata without network calls.
 */
export function createBuiltinCatalogIndex(
  models: readonly BuiltinModelSnapshot[],
  nonChatModels: readonly BuiltinNonChatSnapshot[] = [],
): BuiltinCatalogIndex {
  const hostRules = buildHostRules(models, nonChatModels);
  const globalMaps = buildCatalogMaps(models);
  const byProvider = new Map<string, BuiltinModelSnapshot[]>();

  for (const model of models) {
    if (model.provider !== undefined) {
      const list = byProvider.get(model.provider) ?? [];
      list.push(model);
      byProvider.set(model.provider, list);
    }
  }

  const providerMaps = new Map<string, CatalogMaps>();
  for (const [provider, providerModels] of byProvider) {
    providerMaps.set(provider, buildCatalogMaps(providerModels));
  }

  // Track exact/bare non-chat IDs globally and per provider, excluding IDs that are also chat models.
  const globalChatIds = new Set(models.map((m) => m.id.trim().toLowerCase()));
  const globalNonChatIds = new Set<string>();
  const providerNonChatIds = new Map<string, Set<string>>();

  for (const item of nonChatModels) {
    const lower = item.id.trim().toLowerCase();
    if (item.provider !== undefined) {
      const providerChatSet = byProvider.get(item.provider);
      const isChatInSameProvider =
        providerChatSet?.some((m) => m.id.trim().toLowerCase() === lower) ?? false;
      if (!isChatInSameProvider) {
        const set = providerNonChatIds.get(item.provider) ?? new Set<string>();
        set.add(lower);
        set.add(stripVendorPrefix(lower));
        providerNonChatIds.set(item.provider, set);
      }
    }
    if (!globalChatIds.has(lower)) {
      globalNonChatIds.add(lower);
    }
  }

  return {
    inferProviderFromBaseUrl(baseUrl: string): string | undefined {
      return matchProviderFromHostRules(baseUrl, hostRules);
    },

    findMatch(
      modelId: string,
      canonicalIds: readonly string[] = [],
      preferredProvider?: string,
    ): BuiltinModelSnapshot | undefined {
      const lookupIds = [modelId, ...canonicalIds];
      if (preferredProvider !== undefined) {
        const scoped = providerMaps.get(preferredProvider);
        if (scoped !== undefined) {
          const match = lookupInMaps(scoped, lookupIds);
          if (match !== undefined) {
            return match;
          }
        }
      }
      return lookupInMaps(globalMaps, lookupIds);
    },

    isKnownNonChatModel(
      modelId: string,
      canonicalIds: readonly string[] = [],
      preferredProvider?: string,
    ): boolean {
      const lookupIds = [modelId, ...canonicalIds]
        .map((id) => id.trim().toLowerCase())
        .filter((id) => id.length > 0);

      if (preferredProvider !== undefined) {
        const scopedNonChat = providerNonChatIds.get(preferredProvider);
        if (scopedNonChat !== undefined) {
          for (const id of lookupIds) {
            if (scopedNonChat.has(id) || scopedNonChat.has(stripVendorPrefix(id))) {
              return true;
            }
          }
        }
      }

      for (const id of lookupIds) {
        if (globalNonChatIds.has(id)) {
          return true;
        }
      }

      return false;
    },
  };
}
