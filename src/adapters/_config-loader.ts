import { readFileSync } from "node:fs";
import path from "node:path";
import {
  type EligibleProviderConfig,
  parseModelsConfigJsonc,
  selectEligibleProviders,
} from "../core/index.js";

const MODELS_JSON_FILENAME = "models.json";

/**
 * Synchronously read `<agentDir>/models.json` and return custom providers eligible
 * for dynamic `/v1/models` discovery. Never performs network I/O.
 *
 * Missing or malformed `models.json` returns an empty list because Pi's own
 * `ModelConfig.load()` surfaces configuration diagnostics to the user.
 */
export function loadEligibleProviders(
  agentDir: string,
  builtinProviderIds: ReadonlySet<string>,
): readonly EligibleProviderConfig[] {
  const modelsJsonPath = path.join(agentDir, MODELS_JSON_FILENAME);
  let rawContent: string;
  try {
    rawContent = readFileSync(modelsJsonPath, "utf8");
  } catch {
    return [];
  }

  const parsed = parseModelsConfigJsonc(rawContent);
  if (!parsed.ok) {
    return [];
  }

  return selectEligibleProviders(parsed.config, builtinProviderIds);
}

/**
 * Re-read `<agentDir>/models.json` and return the current eligible config for a single provider,
 * or `undefined` if the provider was removed, lost its `baseUrl`, or opted out via `"models"`.
 */
export function loadEligibleProviderById(
  agentDir: string,
  providerId: string,
  builtinProviderIds: ReadonlySet<string>,
): EligibleProviderConfig | undefined {
  return loadEligibleProviders(agentDir, builtinProviderIds).find(
    (entry) => entry.id === providerId,
  );
}
