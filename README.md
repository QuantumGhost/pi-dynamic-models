# pi-dynamic-models

A [Pi](https://github.com/earendil-works/pi) extension that dynamically fetches model lists and metadata from `/v1/models` for custom providers configured in Pi's native `models.json`.

- **Zero extra config files & zero non-schema keys**: configure providers directly in Pi's standard `models.json` (JSONC comments and trailing commas supported).
- **Native Pi `Provider` integration**: uses `pi.registerProvider(provider)` so Pi's `composeModelProvider()` automatically layers `baseUrl`, `apiKey`, `headers`, `authHeader`, `compat`, `modelOverrides`, and `auth.json` credentials on top.
- **Native `models-store.json` caching**: implements Pi's two-phase `refreshModels(context)` lifecycle with offline cache hydration, conditional HTTP requests (`ETag` / `If-None-Match` and `Last-Modified` / `If-Modified-Since`), and automatic persistence in Pi's built-in `models-store.json`.
- **Target baseline**: Pi `>= 1.9.0` (verified on `1.10.0`), Node.js `>= 22.19.0`.

## Installation

```bash
pi install /path/to/pi-dynamic-models
```

Or load directly for testing:

```bash
pi -e ./dist/pi-dynamic-models.mjs
```

## Configuration (`models.json`)

Add any custom provider to your Pi `models.json` (`<agentDir>/models.json`, dynamically resolved via `getAgentDir()` to support `--agent-dir`):

```jsonc
{
  "providers": {
    "my-gateway": {
      "name": "My Gateway",
      "baseUrl": "https://gateway.example.com/v1",
      "api": "openai-completions",
      // Configure authentication via apiKey ("$ENV", "${ENV}", "!command", or literal),
      // `/login` (auth.json), or custom `headers`. For unauthenticated local gateways,
      // follow Pi's convention and set a placeholder such as `"apiKey": "local"`.
      "apiKey": "$MY_GATEWAY_API_KEY"
      // Omit "models" to enable automatic /v1/models discovery
    }
  }
}
```

### Authentication

Aligned with Pi's `models.json` conventions, a dynamic provider is considered configured when any of the following is present:

- A stored credential in `auth.json` (via `/login`), or
- An `apiKey` in `models.json` (`$ENV`, `${ENV}`, `!command`, or literal — use a placeholder like `"local"` or `"ollama"` for unauthenticated local servers), or
- Non-empty custom `headers` in `models.json` whose referenced `$ENV` / `${ENV}` variables are defined.

Providers with none of the above remain unconfigured so missing keys are not silently sent unauthenticated.

### Auto-Discovery Trigger Rules

A provider entry in `models.json` triggers automatic `/v1/models` discovery **if and only if** all of the following hold:

1. Its provider ID is **not** a Pi built-in provider (checked against `getBuiltinProviders()` plus `radius`, `google-ai-ultra`, and `llama.cpp`) and does not set `"oauth": "radius"`.
2. It specifies a non-empty `"baseUrl"`.
3. It **omits** the `"models"` key entirely.

| `"models"` setting in `models.json` | Behavior |
|---|---|
| Omitted (key absent) | **Auto-fetches** `/v1/models` and persists to `models-store.json`. |
| `"models": [...]` | **Skipped** (uses your manual static list). |
| `"models": []` | **Skipped** (explicit opt-out). |
| `"models": null` | **Unsupported by Pi's `models.schema.json`!** Pi's `ModelConfig.load()` requires `models` to be an array when present; setting `"models": null` fails validation for the entire `models.json` file. Always omit the `"models"` key instead. |

### Wire Protocol (`api`) Layering

Wire protocol (`api`) is strictly a **provider-level** declaration in `models.json` (defaulting to `"openai-completions"` if omitted). This plugin never guesses per-model wire protocols from model IDs—protocol translation is handled by your gateway.

- For `openai-completions`, `openai-responses`, and other versioned endpoints, discovery requests `<baseUrl>/models`.
- For `anthropic-messages` bases without a version suffix (e.g., `https://opencode.ai/inference/go/anthropic`), discovery tries `<baseUrl>/v1/models` first with `x-api-key` and `anthropic-version: 2023-06-01`, falling back to `<baseUrl>/models` on `404`.

### Metadata Precedence

For each discovered chat-capable model (non-chat entries such as `embedding`, `decision`, and `:batch`-only endpoints are excluded), metadata is resolved in order:

1. **Authoritative `/v1/models` fields** from the upstream gateway:
   - Display name (`name`, `display_name`)
   - Context & output limits (`top_provider.context_length`, `context_window`, `context_length`, `limit.context`, `max_input_tokens`, `top_provider.max_completion_tokens`, `max_output_tokens`, `limit.output`)
   - Input modalities (`architecture.input_modalities`, `modalities.input` including MIME types like `image/jpeg`, `architecture.modality`, `capabilities.vision`)
   - Pricing (`pricing` in `$/token` with prompt-length `overrides` converted to `$/1M` tokens and negative sentinels clamped to `0`; `cost.text` in `$/1M` tokens with retention cache maps and context tiers; flat `cost`)
   - Reasoning & thinking effort levels (`reasoning`, `capabilities.reasoning`, `reasoning_levels`, `supported_reasoning_levels`, `supported_parameters`) mapped to `reasoning` and `thinkingLevelMap`
2. **Pi built-in catalog enrichment** (`getBuiltinModels()` normalized by ID, canonical slug/ID, vendor prefix, and version/tag aliases) for gateways that return minimal payloads (such as Anthropic `/v1/models`).
3. **Sensible defaults** (`contextWindow: 128000`, `maxTokens: 16384`, `input: ["text"]`, `reasoning: false`, zero cost).

Any `modelOverrides` or `compat` configured in `models.json` are automatically applied last by Pi's `composeModelProvider()`.

## Manual Refresh & Fallback Inspection

Because non-interactive commands such as `pi -p` and `pi --list-models` run offline using `models-store.json` (upstream Pi issue `#10623`), this plugin registers a slash command:

```text
/models-refresh [provider-id ...]
/models-refresh --fallbacks [provider-id ...]
```

- `/models-refresh [provider-id ...]` triggers a forced network refresh (`allowNetwork: true, force: true`) through `ctx.modelRegistry.refresh()` and updates `models-store.json`.
- `/models-refresh --fallbacks [provider-id ...]` is a read-only command that displays the full in-memory per-provider, per-model breakdown of any models whose `contextWindow`, `maxTokens`, `reasoning`, or `input` fell back to hardcoded defaults (neither returned by `/v1/models` nor matched in Pi's built-in catalog, and not covered by `modelOverrides` in `models.json`). Zero diagnostic files are written to disk. Missing `cost` defaults to `0` silently without warning.
- When fallbacks occur, Pi shows one aggregated, deduplicated warning per provider (listing up to 3 model IDs plus `and N more`). Setting the missing fields in `modelOverrides` in `models.json` silences those warnings automatically.

## Development

```bash
npm install
npm run validate
```

`npm run validate` runs:
- `npm run format:check` (Biome formatting)
- `npm run lint` (Biome lint + TypeScript AST architecture boundary gate)
- `npm run check` (`tsc --noEmit` with strict compiler flags)
- `npm run build` & `npm run check:bundles` (esbuild self-contained ESM bundle check)
- `npm run coverage:unit` (colocated I/O-free unit tests, `>= 90%` lines/branches/functions)
- `npm run coverage:integration` (real sanitized API fixtures, mock HTTP lifecycle, and isolated Pi CLI E2E, `>= 80%` lines/branches/functions)
