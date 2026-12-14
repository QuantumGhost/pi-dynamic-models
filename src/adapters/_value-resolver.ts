import { execFile } from "node:child_process";
import { ModelsError } from "@earendil-works/pi-ai";
import { ConfigValueKind, parseConfigValueReference, resolveTemplateParts } from "../core/index.js";

const COMMAND_TIMEOUT_MS = 10_000;

export type CommandExecutor = (command: string, signal: AbortSignal) => Promise<string | undefined>;

function defaultExecuteCommand(command: string, signal: AbortSignal): Promise<string | undefined> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }

  const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
  const args = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command];
  const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(COMMAND_TIMEOUT_MS)]);

  return new Promise<string | undefined>((resolve, reject) => {
    execFile(
      shell,
      args,
      {
        encoding: "utf8",
        signal: combinedSignal,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout) => {
        if (error !== null) {
          if (signal.aborted) {
            reject(signal.reason ?? error);
            return;
          }
          resolve(undefined);
          return;
        }
        const trimmed = stdout.trim();
        resolve(trimmed.length > 0 ? trimmed : undefined);
      },
    );
  });
}

export interface ResolveHeadersOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly executeCommand?: CommandExecutor;
}

/**
 * Resolve custom header values from `models.json` supporting `$ENV`, `${ENV}`,
 * `$$`/`$!` escapes, and async cancellable `!command` execution (without permanent caching).
 * Throws a sanitized `ModelsError` (never containing secret values or command arguments)
 * if a configured header cannot be resolved.
 */
export async function resolveConfiguredHeaders(
  rawHeaders: Readonly<Record<string, string>> | undefined,
  providerId: string,
  options: ResolveHeadersOptions = {},
): Promise<Readonly<Record<string, string>> | undefined> {
  if (rawHeaders === undefined) {
    return undefined;
  }

  const execute = options.executeCommand ?? defaultExecuteCommand;
  const signal = options.signal ?? new AbortController().signal;
  const lookupEnv = (name: string): string | undefined => options.env?.[name] ?? process.env[name];

  const resolved: Record<string, string> = {};
  for (const [headerName, rawValue] of Object.entries(rawHeaders)) {
    const reference = parseConfigValueReference(rawValue);
    let resolvedValue: string | undefined;

    if (reference.kind === ConfigValueKind.Command) {
      resolvedValue = await execute(reference.command, signal);
    } else {
      resolvedValue = resolveTemplateParts(reference.parts, lookupEnv);
    }

    if (resolvedValue === undefined) {
      throw new ModelsError(
        "auth",
        `Failed to resolve header "${headerName}" for provider "${providerId}"`,
      );
    }

    resolved[headerName] = resolvedValue;
  }

  return resolved;
}
