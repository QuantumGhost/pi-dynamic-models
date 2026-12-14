# Pi (`earendil-works/pi`) API Baseline Research Report

Research baseline for `pi-dynamic-models`, inspected against the locally installed Pi **`1.10.0`** (`<pi-install-dir>`, `@earendil-works/pi-coding-agent@1.10.0`, `@earendil-works/pi-ai@1.10.0`) and upstream `earendil-works/pi` releases, npm registry, and GitHub issues.

---

## 1. Latest Versions, API Changelog Timeline & Recommended Baseline

- **Local vs Latest**: Local install is **`1.10.0`**, which is also the **latest release** on both GitHub (`v1.10.0`, published 2026-12-11) and npm (`@earendil-works/pi-coding-agent` `latest: 1.10.0`; Node `>=22.19.0`).

### Key API Milestones (`CHANGELOG.md`)

| Version | Date | Relevant API / Behavior Change |
|---|---|---|
| **0.50.0** | 2026-01-26 | Introduced `pi.registerProvider(name, config)`; `models.json` header env/`!command` resolution. |
| **0.51.0** | 2026-02-01 | `models.json` model entries only require `id`; other fields get defaults. |
| **0.52.7** | 2026-02-06 | Added `modelOverrides`; `models.json` `models` changed from replacement to merge-by-id. |
| **0.55.2** | 2026-02-27 | Added `pi.unregisterProvider()`; post-load `registerProvider()` takes effect immediately. |
| **0.63.0** | 2026-03-27 | Replaced `ModelRegistry.getApiKey()` with `getApiKeyAndHeaders()` (request-time resolution). |
| **0.71.0** | 2026-04-30 | Added top-level `name` to `pi.registerProvider()`. |
| **0.72.0** | 2026-05-01 | Replaced `compat.reasoningEffortMap` with model-level `thinkingLevelMap`; per-model `baseUrl`. |
| **0.73.1** | 2026-05-07 | JSONC support (comments + trailing commas) in `models.json`. |
| **0.74.0** | 2026-05-07 | Package scope renamed from `@mariozechner/*` to `@earendil-works/*`. |
| **0.80.0** | 2026-06-23 | Moved legacy global `pi-ai` APIs to `@earendil-works/pi-ai/compat`; stored `auth.json` creds satisfy auth for `models.json` providers without `apiKey`. |
| **0.80.4** | 2026-07-09 | `models.json` `modelOverrides` applies to extension-registered provider models. |
| **0.80.6** | 2026-07-09 | Added `cost.tiers` (request-wide input pricing tiers). |
| **0.80.8** | 2026-07-16 | **Major runtime overhaul**: introduced `ModelRuntime`, `models-store.json`, `refreshModels(context)`, async `ModelRegistry.refresh()`, native `Provider` composition; removed `AuthStorage` from public exports. |
| **0.81.0** | 2026-07-21 | Added built-in `llama.cpp` dynamic provider extension (persisted to `models-store.json` in `0.82.1`). |
| **0.84.0** | 2026-08-06 | **Finalized refresh contract**: replaced `context.store` with read-only `context.stored` + generation-checked `context.publish({ persist, update })`; `ModelRegistry.refresh(options)` returns `Promise<ModelsRefreshResult>`; `ProviderHeaders` supports `string \| null`. |
| **0.99.0** | 2026-09-29 | Multi-operation model types (`"chat" \| "image" \| "classifier"`), `getAllModels()`, `getModelsOfType()`. |
| **1.0.2** | 2026-10-04 | Added `samplingParamsByThinkingLevel` to `models.json` and `Model`. |
| **1.2.0** | 2026-10-12 | Published `models.schema.json`; per-key OpenRouter catalog personalization (`GET /models/user`). |
| **1.4.0** | 2026-10-21 | Exposed `@earendil-works/pi-ai/models` in extension loader aliases/virtual modules. |
| **1.5.0** | 2026-11-02 | `pi-ai` stopped re-exporting TypeBox (`Type` moved to `typebox`, shimmed for extensions via `pi-ai-extension-view.js`). |
| **1.7.0** | 2026-11-27 | Added `--agent-dir`; surfaced `models.json` errors as warning diagnostics in `-p`, `--mode json`, `--mode rpc` (#12522). |
| **1.9.0** | 2026-12-09 | Added `rank` and `label` fields on `BaseModel` / `ProviderModelConfig`; unified exported `ProviderModelConfig` with runtime types (added `samplingParamsByThinkingLevel`, classifier `compat`). |
| **1.10.0** | 2026-12-11 | Latest; llama.cpp `chat_template_caps.reasoning_effort_levels` -> `thinkingLevelMap`. |

### Recommended Pi Baseline Version

- **Target baseline: `Pi >= 1.9.0`** (developed & verified against **`1.10.0`**).
  - Provides the finalized `RefreshModelsContext` (`stored` + `publish()`), `models-store.json`, `@earendil-works/pi-ai/models` + `/providers/all` loader aliases, `models.json` diagnostics across all modes, `--agent-dir`, unified `ProviderModelConfig` types, and `rank`/`label` support with zero legacy shims.

---

## 2. `models.json` Schema & `ModelRuntime` Behavior (`models` key cases)

Inspected files in Pi 1.10.0:
- `schemas/models.schema.json`
- `dist/core/model-config.js` (`ProviderConfigSchema`, `ModelConfig.load()`)
- `dist/core/provider-composer.js` (`applyModelsJson()`, `composeModelProvider()`, `composeApiKeyAuth()`)
- `dist/core/model-runtime.js` (`ModelRuntime.composeProvider()`, `rebuildProviders()`)

### Schema & Runtime Behavior Matrix

| Provider entry in `models.json` | `models.schema.json` / TypeBox validation | `applyModelsJson()` (`provider-composer.js:158-167`) | Effect on Pi / warnings |
|---|---|---|---|
| **Omitted `"models"`** (with `baseUrl`, `api`, etc.) | **VALID** (`models: Type.Optional(Type.Array(...))`) | **VALID** as long as ≥1 of `baseUrl`, `headers`, `compat`, `modelOverrides`, `apiKey`, `oauth`, or `authHeader` is present | **Zero errors/warnings.** Provider composes with `0` static models; `models.json` acts as provider config/overlay. |
| **`"models": []`** (with `baseUrl`, etc.) | **VALID** | **VALID** (same condition as omitted) | **Zero errors/warnings.** Manual empty array; per project requirements, do NOT auto-fetch when `"models"` is manually set. |
| **`"models": null`** | **INVALID** (`Expected array`) | Never reached | **Breaks ALL of `models.json`!** `ModelConfig.load()` returns empty `Map` + `error` string, surfaced as a warning diagnostic in all modes (`interactive`, `-p`, `json`, `rpc`, `--list-models`). **Cannot be used because Pi's schema forbids `null`.** |
| **Manual `"models": [...]`** | **VALID** | Upserts each entry by `id` onto `baseModels` | **Zero errors/warnings.** Per project requirements, do NOT auto-fetch when `"models"` is manually set. |
| **Empty `{}` or only `{"api": "..."}`** | **VALID** in JSON Schema | **Throws** `must specify "baseUrl", "headers", "compat", "modelOverrides", or "models"` | Recorded in `compositionErrors` -> warning diagnostic. (Not eligible since `/v1/models` requires `baseUrl`.) |

### Critical Architectural Finding: Native `Provider` vs Legacy `ProviderConfig`

In `dist/core/model-runtime.js:160-177`:
```ts
const base = this.nativeExtensionProviders.get(providerId) ?? this.builtins.get(providerId);
const extension = this.extensionProviders.get(providerId);
const provider = composeModelProvider(providerId, base, this.config, extension);
```

1. **Registering a native `Provider` (`pi.registerProvider(provider)`) is strongly preferable** over `pi.registerProvider(name, config)`:
   - Pi treats our native `Provider` as `base`, and **automatically composes `models.json` ON TOP OF IT**:
     - `models.json` `baseUrl` & `compat` apply to every dynamically discovered model.
     - `models.json` `apiKey` (`$ENV`, `!command`, literal), `headers`, `authHeader`, and `auth.json` `/login` credentials are automatically composed by `composeApiKeyAuth()`.
     - `models.json` `modelOverrides` apply last on top of every discovered model.
     - `provider.refreshModels` calls `await base.refreshModels(context)` directly.
     - **Immune to issue #11174**: `base` lives in `this.nativeExtensionProviders`, so its in-memory model list survives `rebuildProviders()` without dropping models mid-refresh.
2. **Guard for built-in providers**: Because `nativeExtensionProviders.get(providerId)` **shadows** `builtins.get(providerId)`, the plugin MUST skip built-in provider IDs (check against `getBuiltinProviders()` from `@earendil-works/pi-ai/providers/all` plus `"radius"`, `"google-ai-ultra"`, `"llama.cpp"`) so a `models.json` proxy override for a built-in provider does not wipe out Pi's built-in catalog/auth.
3. **Eligibility rule for `models.json` providers**:
   - Non-built-in provider ID.
   - Has a `baseUrl`.
   - Does **NOT** have the `"models"` key set (omitted / `undefined`). If `"models"` is present (whether non-empty `[...]` or empty `[]`), skip auto-fetching.

---

## 3. Pi Built-in Capabilities to Reuse

### Extension Loader Module Aliases (`dist/core/extensions/loader.js:65-88`)
Pi maps these imports directly to its own runtime singletons (MUST be `peerDependencies: "*"`, NEVER in `dependencies`):
- `@earendil-works/pi-coding-agent`
- `@earendil-works/pi-ai`
- `@earendil-works/pi-ai/models`
- `@earendil-works/pi-ai/providers/all`
- `@earendil-works/pi-ai/compat`
- `@earendil-works/pi-ai/oauth`
- `@earendil-works/pi-agent-core`, `@earendil-works/pi-tui`, `typebox`

### Key Types & APIs
- `pi.registerProvider(provider: Provider): void`
- `createProvider<TApi>(options)` from `@earendil-works/pi-ai` / `@earendil-works/pi-ai/models`
- `RefreshModelsContext`: `{ credential?, stored?, publish({ persist?, update? }), allowNetwork, force?, signal, baseUrl? }`
- `ModelsStoreEntry`: `{ models: readonly AnyModel[], lastModified?, checkedAt?, etag? }`
- `getAgentDir()` from `@earendil-works/pi-coding-agent` (**call dynamically inside factory/handlers, NEVER cache at module top-level** because `--agent-dir` mutates `PI_CODING_AGENT_DIR` after module load)
- `getBuiltinProviders()`, `getBuiltinModels(provider)`, `getBuiltinModel(provider, id)` from `@earendil-works/pi-ai/providers/all` (can enrich missing metadata when `/v1/models` omits fields)
- `@earendil-works/pi-ai/compat`: lazy API factories (`openAICompletionsApi`, `openAIResponsesApi`, `anthropicMessagesApi`, `googleGenerativeAIApi`, `mistralConversationsApi`, `getApiProvider`)

### Refresh Lifecycle & `models-store.json`
`Models.refresh()` runs two phases per provider:
1. **Offline/Restore phase (`allowNetwork: false`)**: Reads `<agentDir>/models-store.json` (lockfile-protected) and invokes `provider.refreshModels({ ..., stored, allowNetwork: false })`.
2. **Network phase (`allowNetwork: true`)**: Runs when `options.allowNetwork !== false`, `PI_OFFLINE` is unset, and provider auth is configured. Passes resolved `credential`, `stored`, `allowNetwork: true`, `force`, `signal`, `baseUrl`.

Pi's `FileModelsStore` (`models-store.json`) persists per-provider models whenever `context.publish({ persist: { models, checkedAt: Date.now(), etag?, lastModified? }, update })` is called — no separate hand-rolled cache file is needed.

### Note on `models.json` `headers` & `apiKey`
- `composeApiKeyAuth()` resolves `models.json`'s `apiKey` (`$ENV`, `!command`, literal) and `auth.json` credentials, passing the resolved key in `context.credential`.
- Note: `context.credential` does NOT carry custom `models.json` `headers` (nor `authHeader`), so if a provider configures custom headers in `models.json`, the plugin should resolve them safely (supporting `$ENV` / `!command` matching Pi's convention) when fetching `/v1/models`.
- Note: `resolveConfigValue()` and `ModelConfig` are internal in Pi and not publicly exported; do NOT deep-import Pi's internal `dist/core/*` paths.

---

## 4. Packaging, Error Handling & Known Issues

### Packaging Conventions
- Standard ESM package (`"type": "module"`), `"keywords": ["pi-package"]`, `"pi": { "extensions": [...] }`.
- Host-provided packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, etc.) MUST be in `"peerDependencies"` with `"*"`, NEVER in `"dependencies"` (Pi's `resource-loader.js` warns if listed in `dependencies`). Put concrete `"1.10.0"` in `"devDependencies"` for local typechecking and testing.
- `"engines": { "node": ">=22.19.0" }`.

### Pi Error Handling Conventions
- **Never perform network I/O inside the extension factory** (`export default function (pi)`): Pi awaits extension factories before startup proceeds. Read `models.json` locally and register native `Provider`s synchronously; let Pi's `refreshModels` lifecycle handle offline hydration and non-blocking background network refresh.
- **Inside `refreshModels(context)`**:
  - Combine caller abort signal with request timeout: `AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)])`.
  - Check `if (context.signal.aborted) return;` before publishing.
  - Let real HTTP/network/parse failures throw standard `Error` (or `ModelsError`) during network refresh: `Models.refresh()` catches thrown errors into `result.errors.set(providerId, error)` without rejecting and **preserves previously published/cached models** (`/model` displays `"Could not refresh <id>; showing cached models."`, while background startup ignores them silently).
  - Never mutate in-memory state outside `context.publish({ update: () => ... })`.
  - Never include API keys, auth headers, or raw secrets in error messages or UI notifications.
  - Gate UI feedback with `if (ctx.hasUI) ctx.ui.notify(...)`.

### Known Upstream Issues to Mitigate
- **`#10623` (OPEN)**: `pi -p` and `pi --list-models` run offline (`allowNetwork: false`) and `pi update --models` skips extensions.
  - *Mitigation*: Always persist discovered models to `models-store.json` via `context.publish({ persist, update })` and provide a manual `/models-refresh` slash command calling `ctx.modelRegistry.refresh({ providers, allowNetwork: true, force: true, signal })`.
- **`#11174` (OPEN)**: Legacy `registerProvider(name, config)` drops models during RPC startup.
  - *Mitigation*: Use native `pi.registerProvider(provider)`.
- **`#12522` (Fixed in `1.7.0`)**: Invalid `models.json` fails loudly in all modes.
  - *Mitigation*: Keep `models.json` 100% compliant with `models.schema.json` (no `"models": null`, no non-schema custom keys required).
- **`#12807` (OPEN)**: Each `registerProvider` call triggers an offline refresh.
  - *Mitigation*: Register only eligible custom providers once inside the extension factory (never re-register in `session_start`).

---

## 5. Local Environment Notes for Live API Testing & Fixtures

- **Local Pi CLI**: `pi` (`1.10.0`, resolved via `PI_BIN` or `PATH`). Always use an isolated `--agent-dir <tmp>` for end-to-end tests; never overwrite the user's `~/.pi/agent/`.
- **`mitmproxy-cli`**: `mitmdump` + `mitmproxy-cli` with the `mitmproxy_cli/addon.py` addon.
- **Target APIs for live testing & sanitized fixtures**:
  1. **OpenRouter**: `https://openrouter.ai/api/v1` (`GET /api/v1/models` is publicly accessible; also supports `OPENROUTER_API_KEY` if set).
  2. **OpenCode Go**: `https://opencode.ai/inference/go/openai/v1` (also `https://opencode.ai/inference/go/anthropic`, `https://opencode.ai/inference/go/google/v1beta`).
  3. **Magpie**: `https://magpie.example.com/v1` (OpenAI-compatible gateway returning `ETag` + `reasoning_levels` metadata).
