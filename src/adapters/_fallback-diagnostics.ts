import {
  type FallbackMetadataField,
  filterReportByModelOverrides,
  formatProviderFallbackWarning,
  type ProviderFallbackReport,
} from "../core/index.js";

export interface FallbackDiagnosticsOptions {
  /**
   * Returns `true` when running in a non-interactive / non-TUI stdout environment
   * (e.g. `--mode rpc`, `-p`, `--mode json`, `--list-models`) where writing a
   * deduplicated summary to `stderr` is safe and will not corrupt an interactive TUI.
   */
  readonly isNonTui?: () => boolean;
  readonly writeStderr?: (line: string) => void;
}

export interface CollectUiWarningsOptions {
  readonly force?: boolean;
}

export interface FallbackDiagnosticsStore {
  record(providerId: string, report: ProviderFallbackReport | undefined): void;
  applyOverrides(
    providerId: string,
    overriddenFieldsByModel: Readonly<Record<string, readonly FallbackMetadataField[]>> | undefined,
  ): void;
  clearProvider(providerId: string): void;
  clearAll(): void;
  getReports(providerIds?: readonly string[]): readonly ProviderFallbackReport[];
  collectPendingUiWarnings(
    providerIds?: readonly string[],
    options?: CollectUiWarningsOptions,
  ): readonly string[];
  emitStderrLine(text: string): void;
}

/**
 * Purely in-memory fallback diagnostics store (never writes any files to disk).
 * Deduplicates notifications by `provider + fallback signature` for both UI
 * (`ctx.ui.notify`) and non-TUI `stderr` output.
 */
export function createFallbackDiagnosticsStore(
  options: FallbackDiagnosticsOptions = {},
): FallbackDiagnosticsStore {
  const reports = new Map<string, ProviderFallbackReport>();
  const lastUiSignature = new Map<string, string>();
  const lastStderrSignature = new Map<string, string>();

  const isNonTui = options.isNonTui ?? (() => process.stdout.isTTY !== true);
  const writeStderr =
    options.writeStderr ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });

  const emitStderrIfNeeded = (report: ProviderFallbackReport): void => {
    if (!isNonTui()) {
      return;
    }
    if (lastStderrSignature.get(report.providerId) === report.signature) {
      return;
    }
    lastStderrSignature.set(report.providerId, report.signature);
    writeStderr(`[pi-dynamic-models] ${formatProviderFallbackWarning(report)}`);
  };

  const selectReports = (providerIds?: readonly string[]): readonly ProviderFallbackReport[] => {
    if (providerIds === undefined) {
      return [...reports.values()];
    }
    const selected: ProviderFallbackReport[] = [];
    for (const providerId of providerIds) {
      const report = reports.get(providerId);
      if (report !== undefined) {
        selected.push(report);
      }
    }
    return selected;
  };

  return {
    record(providerId: string, report: ProviderFallbackReport | undefined): void {
      if (report === undefined) {
        reports.delete(providerId);
        lastUiSignature.delete(providerId);
        lastStderrSignature.delete(providerId);
        return;
      }
      reports.set(providerId, report);
      emitStderrIfNeeded(report);
    },

    applyOverrides(
      providerId: string,
      overriddenFieldsByModel:
        | Readonly<Record<string, readonly FallbackMetadataField[]>>
        | undefined,
    ): void {
      const existing = reports.get(providerId);
      if (existing === undefined) {
        return;
      }
      const updated = filterReportByModelOverrides(existing, overriddenFieldsByModel);
      this.record(providerId, updated);
    },

    clearProvider(providerId: string): void {
      reports.delete(providerId);
      lastUiSignature.delete(providerId);
      lastStderrSignature.delete(providerId);
    },

    clearAll(): void {
      reports.clear();
      lastUiSignature.clear();
      lastStderrSignature.clear();
    },

    getReports: selectReports,

    collectPendingUiWarnings(
      providerIds?: readonly string[],
      collectOptions: CollectUiWarningsOptions = {},
    ): readonly string[] {
      const warnings: string[] = [];
      for (const report of selectReports(providerIds)) {
        if (
          collectOptions.force !== true &&
          lastUiSignature.get(report.providerId) === report.signature
        ) {
          continue;
        }
        lastUiSignature.set(report.providerId, report.signature);
        warnings.push(formatProviderFallbackWarning(report));
      }
      return warnings;
    },

    emitStderrLine(text: string): void {
      if (!isNonTui()) {
        return;
      }
      writeStderr(text);
    },
  };
}
