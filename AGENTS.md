# AGENTS.md

Engineering and architecture guidelines for human and AI contributors working on `pi-dynamic-models`. Read this before modifying the repository.

## Project Scope & Pi Baseline

- This repository implements a single [Pi](https://github.com/earendil-works/pi) extension (`pi-dynamic-models`) that dynamically fetches model lists and metadata from `/v1/models` for custom providers configured in Pi's native `models.json`.
- **Target baseline**: Pi **`>= 1.9.0`** (verified against `1.10.0`) and Node.js **`>= 22.19.0`**. See `docs/pi-api-baseline.md` for the detailed Pi API contract and upstream issue mitigations (`#10623`, `#11174`, `#12522`, `#12807`).
- **Core product invariants**:
  - **Zero extra config files and zero non-schema custom keys**: users configure providers directly in Pi's native `<agentDir>/models.json` (JSONC supported, `<agentDir>` resolved dynamically via `getAgentDir()`).
  - **Strict auto-discovery trigger**: auto-fetch **only** for non-built-in providers with a non-empty `baseUrl` that **omit** the `"models"` key. Never auto-fetch when `"models"` is manually set (`[...]` or `[]`). Never recommend `"models": null` (Pi's `models.schema.json` rejects `null` and fails the entire file).
  - **Built-in provider guard**: never register over Pi's built-in provider IDs (`getBuiltinProviders()`, `radius`, `google-ai-ultra`, `llama.cpp`) or `oauth: "radius"` entries.
  - **Provider-level wire protocol**: always use the provider-level `api` declared in `models.json` (defaulting to `openai-completions`). Never guess per-model wire protocols from model IDs.
  - **Metadata precedence**: authoritative `/v1/models` fields > Pi built-in catalog enrichment (`getBuiltinModels()`) > safe defaults. Never copy paid built-in pricing onto `:free` / `-free` aliases.

## Pi Architecture & Capability Reuse

Follow Pi's native architecture and reuse host capabilities instead of reimplementing them:

- **Native `Provider` registration**: register via `pi.registerProvider(provider)` (not legacy `pi.registerProvider(name, config)`) so Pi's `composeModelProvider()` automatically layers `models.json` (`baseUrl`, `apiKey`, `headers`, `authHeader`, `compat`, `modelOverrides`) and `auth.json` credentials on top, and survives `rebuildProviders()` (`#11174`).
- **Two-phase `refreshModels(context)` & `models-store.json`**:
  - Never perform network I/O inside the extension factory (`src/index.ts`); startup registration must stay synchronous and lightweight.
  - Re-read `models.json` via `getAgentDir()` at refresh time so configuration edits and opt-outs take effect cleanly without sending stale headers to new endpoints.
  - Restore compatible cached models from `context.stored` via `context.publish({ update })` in both offline (`allowNetwork: false`) and online phases, and persist fresh catalogs via `context.publish({ persist, update })` into Pi's built-in `models-store.json`. Do not maintain a second disk cache file.
  - Validate cached provenance (`baseUrl` and `api`) before reusing stored models or conditional HTTP validators (`ETag` / `Last-Modified`).
- **Host API reuse**:
  - Use `@earendil-works/pi-coding-agent` (`getAgentDir()`, called dynamically—never cached at module top-level) and `@earendil-works/pi-ai` (`ModelsError`, `isModelType`, `Provider`, `RefreshModelsContext`, etc.).
  - Use `@earendil-works/pi-ai/compat` for streaming implementations and `@earendil-works/pi-ai/providers/all` for built-in provider detection and catalog enrichment.
  - Do not deep-import unexported Pi internal paths (`dist/core/*`).
  - Gate all UI notifications with `ctx.hasUI` (`ctx.ui.notify(...)`).

## Toolchain

The repository targets Node.js `>= 22.19.0` (`.npmrc` sets `engine-strict=true`).

- **npm** manages dependencies and `package-lock.json`. Never edit `package-lock.json` by hand.
- **TypeScript 5.9** checks every source, script, and test file (`npm run check`); `tsconfig.json` enables `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `noImplicitOverride`, `noPropertyAccessFromIndexSignature`, `noFallthroughCasesInSwitch`, and `module: "nodenext"`.
- **Biome** owns formatting and standard lint rules (`biome.json` covers `src`, `scripts`, `tests`, and root config files, excluding `tests/fixtures`).
- **Vitest** with `@vitest/coverage-v8` owns both the unit and integration test suites.
- **esbuild** builds the committed self-contained ESM extension bundle (`dist/pi-dynamic-models.mjs`).
- **`tsx`** runs TypeScript repository tooling (`scripts/build.ts`, `scripts/check/architecture.ts`). Node's native type stripping is **not** an option because this repository uses native TypeScript string `enum`s for closed domain sets. `tsx` stays in `devDependencies` and never enters the bundle.

## Dependencies & Plugin Distribution

Prefer capabilities in this order:

1. Node.js built-in modules (`node:*`) and Web Platform APIs (`fetch`, `URL`, `AbortSignal`).
2. Pi host-provided packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`).
3. Mature, focused third-party libraries (such as `zod`) bundled into the extension artifact when needed.
4. Repository-local implementations only when the preceding options do not meet the requirements.

Adding a framework requires explicit user approval.

- **Pi host packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, etc.) MUST be declared in `peerDependencies` with `"*"` and pinned in `devDependencies` for typechecking/testing—NEVER in `dependencies`.**
- The installable artifact (`dist/pi-dynamic-models.mjs`, declared via `package.json` `"pi": { "extensions": ["./dist/pi-dynamic-models.mjs"] }`) is a committed, self-contained ESM bundle with **zero runtime `dependencies`**. Only `node:*` and `@earendil-works/*` imports may remain external.
- After modifying `src/`, run `npm run build` and commit the regenerated `dist/pi-dynamic-models.mjs`. `npm run check:bundles` rebuilds in memory (`esbuild` `write: false`) and fails if the committed bundle is missing, drifted, or carries a disallowed external import.

## Visibility & Module Boundaries

- Keep types, functions, classes, and constants module-local by default. Export a declaration only when another file needs to import it.
- Treat each directory under `src/` (`src/core/`, `src/adapters/`) as a visibility boundary. Prefix package-internal modules with `_` (for example, `_mapper.ts`). External packages must not import or re-export `_`-prefixed modules; integration tests may import `_`-prefixed modules only from the mirrored package they directly test (`tests/adapters/` -> `src/adapters/`).
- Respect the dependency direction:
  - `src/core/` depends on nothing local (only type-only imports from `@earendil-works/pi-ai` and pure libraries such as `zod`).
  - `src/adapters/` may depend on `src/core/` and Pi/Node APIs.
  - `src/index.ts` composes `src/adapters/` into the Pi extension entrypoint.
  - `scripts/` and `tests/` may depend on production modules; nothing in `src/` may depend on `scripts/` or `tests/`.
- **`src/core/` must stay pure**: no `node:*` imports, no direct `fetch`, `process`, filesystem, or environment access. All I/O and external effects belong in `src/adapters/` and `src/index.ts`.

## TypeScript Type Safety

Use the type system to make invalid states unrepresentable. Parsing must refine the type: consume unstructured input and return a concrete internal type preserving invariants established at the boundary.

Keep external data at the repository boundary (`models.json` JSONC, HTTP `/v1/models` responses, disk fixtures, subprocess outputs) and convert it once into concrete internal types before propagation:

- Model mutually exclusive or state-dependent data with discriminated unions or separate types rather than unrelated booleans or bags of optional fields.
- Keep function signatures state-specific. Avoid `Partial<T>` or broad containers that make invalid intermediate states representable.
- Represent closed sets of string-valued domain states with **native TypeScript string `enum`s** as the single source of truth. Do not duplicate closed domains with parallel string-literal unions or raw `z.enum([...])` string lists.
- Do not repeat semantically meaningful literals across sites that must change together; give shared concepts a single named constant or enum member. Leave incidental text inline.
- **Forbidden type-system escapes**:
  - No explicit `any` and no implicit-`any` shims (such as `Object.create(null)` or `Object.assign(Object.create(null), ...)` to bypass strict interface checks—define narrow typed interfaces instead).
  - No lowercase TypeScript `object` type (runtime `typeof v === "object"` and `z.object(...)` are fine).
  - No `as Type` assertions, angle-bracket `<Type>` assertions, or `!` non-null assertions. Use runtime parsing, control-flow narrowing, `satisfies`, discriminated unions, or explicit typed construction. (`as const` is allowed when it only preserves literal types.)
  - No `z.unknown()`, `z.any()`, or `Record<string, unknown>` propagated as an internal model.
  - Use `unknown` only for boundary parser parameters and `catch` clauses. Name concrete boundary schemas with the `Schema` suffix and validate every `JSON.parse()` result immediately with a `*Schema.parse` or `*Schema.safeParse` call.
  - Do not suppress rules with `@ts-ignore`, `@ts-expect-error`, or `biome-ignore`. Fix the boundary or type model instead.

### Rule Ownership (`npm run lint`)

`npm run lint` runs Biome first and `scripts/check/architecture.ts` second, with non-overlapping responsibilities:

- **Biome** (`biome.json`): formatting, `noExplicitAny`, `noNonNullAssertion`, `noTsIgnore`, `useNodejsImportProtocol`, and import organization.
- **`scripts/check/architecture.ts`**: `_`-prefixed module privacy (static imports, re-exports, dynamic imports), dependency direction, `src/core/` purity (`node:*`, `fetch`, `process`), lowercase `object` ban, `as Type` (allowing `as const`) and angle-bracket assertion ban, `z.unknown()` ban, immediate `*Schema.parse/safeParse` on `JSON.parse()`, `unknown` restriction to boundary parameters and `catch` clauses, and `@ts-ignore` / `@ts-expect-error` / `biome-ignore` ban.

## Error Handling & Security (Pi Conventions)

Follow Pi's native runtime exception model rather than introducing custom result wrappers:

- **In `refreshModels(context)`**:
  - Combine `context.signal` with a per-request timeout (`AbortSignal.any([context.signal, AbortSignal.timeout(...)])`). Re-throw/return cleanly when aborted without publishing stale data.
  - Throw sanitized `ModelsError` (or `Error`) on real network, HTTP, redirect, header-resolution, or payload-schema failures. Pi's `Models.refresh()` catches thrown errors into `result.errors` without rejecting and automatically preserves previously cached models.
  - Never mutate provider model state outside `context.publish({ update })`.
- **Credential & diagnostic hygiene**:
  - Error messages, logs, and UI notifications must **never** include API keys, bearer tokens, `x-api-key` values, raw response bodies, or raw upstream `!command` arguments.
  - In `/models-refresh` (`src/index.ts`), never display arbitrary upstream `error.message` strings verbatim; emit categorized, allowlisted diagnostics instead.
  - Use `redirect: "manual"` on HTTP fetches and never forward authentication or custom headers across origins (only bounded same-origin redirects are permitted).
  - Resolve `!command` headers asynchronously with cancellation/timeout support; do not permanently cache command credentials or failures.
  - Never commit `.local/`, credentials, session cookies, private hostnames, or unsanitized captures. Any committed fixture under `tests/fixtures/` must be fully redacted and verified secret-free.

## Testing & Coverage

- A test performing **no I/O** (reading env vars does not count as I/O) is a **unit test**. Place unit tests colocated with source/script files as `*.test.ts`.
- Any test performing **I/O** (filesystem, HTTP servers, fixtures, child processes, Pi CLI) is an **integration test**. Place integration tests under `tests/**/*.test.ts` (without an `.integration.` suffix), mirroring the `src/` path when testing a specific module.
- **Coverage thresholds** (enforced via `@vitest/coverage-v8`):
  - Unit tests (`npm run coverage:unit`): **`>= 90%`** lines, branches, and functions over `src/core/`.
  - Integration tests (`npm run coverage:integration`): **`>= 80%`** lines, branches, and functions over `src/`.
  - Coverage exclusions live in `vitest.unit.config.ts` and `vitest.integration.config.ts`; add an exclusion only when a module genuinely cannot be exercised by that suite.
- **Isolated Pi CLI E2E**: always run Pi CLI tests against an isolated temporary `--agent-dir <tmp>` and never read or modify the user's real `~/.pi/agent/`. Resolve the `pi` binary portably (`PI_BIN` env or `PATH`), fail loudly if `dist/pi-dynamic-models.mjs` is missing, and never mask failed online discovery with synthetic fallback caches.

## Validation

Run before committing or submitting changes:

```bash
npm run format:check
npm run lint
npm run check
npm run check:bundles
npm run coverage:unit
npm run coverage:integration
```

Or run the full gate at once:

```bash
npm run validate
```

If `src/` changed, run `npm run build` first so `dist/pi-dynamic-models.mjs` is updated before `npm run validate`.
