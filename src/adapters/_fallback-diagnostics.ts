import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  deriveFallbackReportWithOverrides,
  type FallbackMetadataField,
  formatProviderFallbackWarning,
  type ModelMetadataFallback,
  type ProviderFallbackReport,
} from "../core/index.js";

export type SessionMode = ExtensionContext["mode"];

export interface SessionUiBinding {
  readonly hasUI: boolean;
  readonly mode?: SessionMode;
  readonly ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
  };
}

export interface FallbackDiagnosticsOptions {
  /**
   * Override non-TUI detection in tests. When omitted, uses `ctx.mode !== "tui"`
   * once a session context is bound, falling back to `process.stdout.isTTY !== true`
   * during early startup before `session_start` fires.
   */
  readonly isNonTui?: () => boolean;
  readonly writeStderr?: (line: string) => void;
}

export interface CollectUiWarningsOptions {
  readonly force?: boolean;
}

export interface FallbackDiagnosticsStore {
  bindSessionUi(ctx: SessionUiBinding): void;
  unbindSessionUi(): void;
  suspendUiPush(): void;
  resumeUiPush(): void;
  recordLiveRefresh(
    providerId: string,
    rawFallbacks: readonly ModelMetadataFallback[],
    overriddenFieldsByModel?: ReadonlyMap<string, readonly FallbackMetadataField[]>,
  ): void;
  applyOverrides(
    providerId: string,
    overriddenFieldsByModel: ReadonlyMap<string, readonly FallbackMetadataField[]> | undefined,
  ): void;
  clearProvider(providerId: string): void;
  clearAll(): void;
  getReports(providerIds?: readonly string[]): readonly ProviderFallbackReport[];
  getUnobservedProviders(providerIds: readonly string[]): readonly string[];
  collectPendingUiWarnings(
    providerIds?: readonly string[],
    options?: CollectUiWarningsOptions,
  ): readonly string[];
  emitStderrLine(text: string): void;
}

/**
 * Purely in-memory fallback diagnostics store (never writes any files to disk).
 * Retains raw (unfiltered) fallback lists per provider so `modelOverrides` additions
 * and removals are reflected non-destructively across offline and `304` refreshes,
 * and pushes deduplicated warnings immediately when background refreshes finish after
 * `session_start`.
 */
export function createFallbackDiagnosticsStore(
  options: FallbackDiagnosticsOptions = {},
): FallbackDiagnosticsStore {
  const observedProviders = new Set<string>();
  const rawFallbacksByProvider = new Map<string, readonly ModelMetadataFallback[]>();
  const effectiveReports = new Map<string, ProviderFallbackReport>();
  const lastUiSignature = new Map<string, string>();
  const lastStderrSignature = new Map<string, string>();

  let boundMode: SessionMode | undefined;
  let boundUiNotify: ((message: string, type: "warning") => void) | undefined;
  let uiPushSuspendDepth = 0;

  const isNonTui = (): boolean => {
    if (options.isNonTui !== undefined) {
      return options.isNonTui();
    }
    if (boundMode !== undefined) {
      return boundMode !== "tui";
    }
    return process.stdout.isTTY !== true;
  };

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

  const emitUiIfBoundAndNeeded = (report: ProviderFallbackReport): void => {
    if (boundUiNotify === undefined || uiPushSuspendDepth > 0) {
      return;
    }
    if (lastUiSignature.get(report.providerId) === report.signature) {
      return;
    }
    lastUiSignature.set(report.providerId, report.signature);
    boundUiNotify(formatProviderFallbackWarning(report), "warning");
  };

  const updateEffectiveReport = (
    providerId: string,
    report: ProviderFallbackReport | undefined,
  ): void => {
    if (report === undefined) {
      effectiveReports.delete(providerId);
      lastUiSignature.delete(providerId);
      lastStderrSignature.delete(providerId);
      return;
    }
    effectiveReports.set(providerId, report);
    emitStderrIfNeeded(report);
    emitUiIfBoundAndNeeded(report);
  };

  const selectReports = (providerIds?: readonly string[]): readonly ProviderFallbackReport[] => {
    if (providerIds === undefined) {
      return [...effectiveReports.values()];
    }
    const selected: ProviderFallbackReport[] = [];
    for (const providerId of providerIds) {
      const report = effectiveReports.get(providerId);
      if (report !== undefined) {
        selected.push(report);
      }
    }
    return selected;
  };

  return {
    bindSessionUi(ctx: SessionUiBinding): void {
      if (ctx.mode !== undefined) {
        boundMode = ctx.mode;
      }
      if (ctx.hasUI) {
        boundUiNotify = (message, type) => {
          ctx.ui.notify(message, type);
        };
        // Flush any reports already recorded before session_start
        for (const report of effectiveReports.values()) {
          emitUiIfBoundAndNeeded(report);
        }
      } else {
        boundUiNotify = undefined;
      }
      // If mode was just learned to be non-TUI (e.g. `-p` or `--mode rpc` on a TTY),
      // emit any un-emitted stderr summaries now.
      for (const report of effectiveReports.values()) {
        emitStderrIfNeeded(report);
      }
    },

    unbindSessionUi(): void {
      boundMode = undefined;
      boundUiNotify = undefined;
      uiPushSuspendDepth = 0;
    },

    suspendUiPush(): void {
      uiPushSuspendDepth += 1;
    },

    resumeUiPush(): void {
      if (uiPushSuspendDepth > 0) {
        uiPushSuspendDepth -= 1;
      }
      if (uiPushSuspendDepth === 0 && boundUiNotify !== undefined) {
        for (const report of effectiveReports.values()) {
          emitUiIfBoundAndNeeded(report);
        }
      }
    },

    recordLiveRefresh(
      providerId: string,
      rawFallbacks: readonly ModelMetadataFallback[],
      overriddenFieldsByModel?: ReadonlyMap<string, readonly FallbackMetadataField[]>,
    ): void {
      observedProviders.add(providerId);
      rawFallbacksByProvider.set(providerId, rawFallbacks);
      const effective = deriveFallbackReportWithOverrides(
        providerId,
        rawFallbacks,
        overriddenFieldsByModel,
      );
      updateEffectiveReport(providerId, effective);
    },

    applyOverrides(
      providerId: string,
      overriddenFieldsByModel: ReadonlyMap<string, readonly FallbackMetadataField[]> | undefined,
    ): void {
      const rawFallbacks = rawFallbacksByProvider.get(providerId);
      if (rawFallbacks === undefined) {
        return;
      }
      const effective = deriveFallbackReportWithOverrides(
        providerId,
        rawFallbacks,
        overriddenFieldsByModel,
      );
      updateEffectiveReport(providerId, effective);
    },

    clearProvider(providerId: string): void {
      observedProviders.delete(providerId);
      rawFallbacksByProvider.delete(providerId);
      effectiveReports.delete(providerId);
      lastUiSignature.delete(providerId);
      lastStderrSignature.delete(providerId);
    },

    clearAll(): void {
      observedProviders.clear();
      rawFallbacksByProvider.clear();
      effectiveReports.clear();
      lastUiSignature.clear();
      lastStderrSignature.clear();
      this.unbindSessionUi();
    },

    getReports: selectReports,

    getUnobservedProviders(providerIds: readonly string[]): readonly string[] {
      return providerIds.filter((id) => !observedProviders.has(id));
    },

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
