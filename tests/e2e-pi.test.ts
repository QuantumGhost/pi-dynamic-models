import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const execFileAsync = promisify(execFile);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLE_PATH = path.join(ROOT_DIR, "dist", "pi-dynamic-models.mjs");
const MAGPIE_FIXTURE_PATH = path.join(ROOT_DIR, "tests", "fixtures", "magpie-models.json");

const FixtureBodySchema = z.object({
  response: z.object({
    body: z.object({
      data: z.array(z.looseObject({ id: z.string() })),
    }),
  }),
});

const ModelsStoreFileSchema = z.record(
  z.string(),
  z.object({
    models: z.array(z.looseObject({ id: z.string(), provider: z.string() })),
    checkedAt: z.number().optional(),
  }),
);

function resolvePiBinary(): string | undefined {
  const fromEnv = process.env["PI_BIN"]?.trim();
  if (fromEnv && existsSync(fromEnv)) {
    return fromEnv;
  }
  const probe = spawnSync("which", ["pi"], { encoding: "utf8" });
  if (probe.status === 0) {
    const resolved = probe.stdout.trim();
    if (resolved.length > 0 && existsSync(resolved)) {
      return resolved;
    }
  }
  return undefined;
}

function startFixtureServer(bodyJson: string): Promise<{
  readonly url: string;
  readonly getHits: () => number;
  readonly waitForFirstHit: (timeoutMs: number) => Promise<boolean>;
  readonly close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    let hits = 0;
    const hitWaiters: Array<() => void> = [];
    const server = http.createServer((req, res) => {
      if (req.url === "/v1/models") {
        hits += 1;
        for (const notify of hitWaiters.splice(0)) {
          notify();
        }
        res.writeHead(200, { "Content-Type": "application/json", ETag: '"e2e-v1"' });
        res.end(bodyJson);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        reject(new Error("Expected TCP address"));
        return;
      }
      const tcp: AddressInfo = addr;
      resolve({
        url: `http://127.0.0.1:${tcp.port}`,
        getHits: () => hits,
        waitForFirstHit: (timeoutMs: number) => {
          if (hits > 0) {
            return Promise.resolve(true);
          }
          return new Promise<boolean>((resHit) => {
            const timer = setTimeout(() => resHit(false), timeoutMs);
            hitWaiters.push(() => {
              clearTimeout(timer);
              resHit(true);
            });
          });
        },
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            server.close((err) => (err ? rejClose(err) : resClose()));
          }),
      });
    });
  });
}

function runPiRpc(
  piBin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  commands: readonly string[],
  waitBeforeClose?: () => Promise<void>,
): Promise<{ readonly stdout: string; readonly stderr: string; readonly code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(piBin, [...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ stdout, stderr, code });
    });

    void (async () => {
      for (const cmd of commands) {
        child.stdin.write(`${cmd}\n`);
      }
      if (waitBeforeClose) {
        await waitBeforeClose();
      }
      child.stdin.end();
    })();
  });
}

describe("Pi CLI end-to-end integration (isolated --agent-dir)", () => {
  const piBin = resolvePiBinary();

  it("requires built dist/pi-dynamic-models.mjs bundle to exist", () => {
    expect(existsSync(BUNDLE_PATH)).toBe(true);
  });

  it.skipIf(piBin === undefined)(
    "discovers models online via Pi RPC, persists to models-store.json, respects opt-out, and lists models in --list-models",
    async () => {
      if (piBin === undefined) return;
      const fixture = FixtureBodySchema.parse(
        JSON.parse(readFileSync(MAGPIE_FIXTURE_PATH, "utf8")),
      );
      const server = await startFixtureServer(JSON.stringify(fixture.response.body));
      const tmpAgentDir = mkdtempSync(path.join(os.tmpdir(), "pi-dm-e2e-online-"));
      const isolatedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: tmpAgentDir,
      };
      delete isolatedEnv["PI_OFFLINE"];

      try {
        writeFileSync(
          path.join(tmpAgentDir, "models.json"),
          JSON.stringify(
            {
              providers: {
                "magpie-test": {
                  name: "Magpie Test",
                  baseUrl: `${server.url}/v1`,
                  api: "openai-completions",
                  apiKey: "test-local-key",
                },
                "opt-out-empty": {
                  name: "Opt Out Empty",
                  baseUrl: `${server.url}/v1`,
                  api: "openai-completions",
                  apiKey: "test-local-key",
                  models: [],
                },
              },
            },
            null,
            2,
          ),
          "utf8",
        );

        const storePath = path.join(tmpAgentDir, "models-store.json");

        // Trigger online discovery via Pi's RPC mode (with /models-refresh or startup refresh)
        const rpcRun = await runPiRpc(
          piBin,
          [
            "--agent-dir",
            tmpAgentDir,
            "--no-extensions",
            "-e",
            BUNDLE_PATH,
            "--mode",
            "rpc",
            "--no-session",
          ],
          isolatedEnv,
          [
            JSON.stringify({ id: "1", type: "prompt", message: "/models-refresh magpie-test" }),
            JSON.stringify({ id: "2", type: "get_available_models" }),
          ],
          async () => {
            await server.waitForFirstHit(8_000);
            await new Promise((r) => setTimeout(r, 500));
          },
        );

        expect(rpcRun.code).toBe(0);
        expect(rpcRun.stderr).not.toContain("Invalid models.json");
        expect(rpcRun.stderr).not.toContain("peerDependencies");
        expect(rpcRun.stderr).not.toContain("Error loading extension");

        // Strong assertions: real HTTP hit happened, store file was written by Pi, opt-out was skipped
        expect(server.getHits()).toBeGreaterThanOrEqual(1);
        expect(existsSync(storePath)).toBe(true);

        const parsedStore = ModelsStoreFileSchema.parse(
          JSON.parse(readFileSync(storePath, "utf8")),
        );
        expect(parsedStore["magpie-test"]?.models.length).toBe(10);
        expect(parsedStore["opt-out-empty"]).toBeUndefined();

        const listRun = await execFileAsync(
          piBin,
          [
            "--agent-dir",
            tmpAgentDir,
            "--no-extensions",
            "-e",
            BUNDLE_PATH,
            "--list-models",
            "magpie-test",
          ],
          {
            env: isolatedEnv,
            timeout: 20_000,
          },
        );

        expect(listRun.stderr).not.toContain("Invalid models.json");
        expect(listRun.stderr).not.toContain("Error");
        expect(listRun.stdout).toContain("magpie-test");
        expect(listRun.stdout).toContain("opencode-zen/big-pickle");
      } finally {
        await server.close();
        rmSync(tmpAgentDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(piBin === undefined)(
    "hydrates pre-seeded models-store.json offline without any network access",
    async () => {
      if (piBin === undefined) return;
      const tmpAgentDir = mkdtempSync(path.join(os.tmpdir(), "pi-dm-e2e-offline-"));
      const offlineEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: tmpAgentDir,
        PI_OFFLINE: "1",
      };

      try {
        writeFileSync(
          path.join(tmpAgentDir, "models.json"),
          JSON.stringify(
            {
              providers: {
                "offline-gw": {
                  name: "Offline GW",
                  baseUrl: "http://127.0.0.1:1/v1",
                  api: "openai-completions",
                  apiKey: "offline-key",
                },
              },
            },
            null,
            2,
          ),
          "utf8",
        );

        writeFileSync(
          path.join(tmpAgentDir, "models-store.json"),
          JSON.stringify(
            {
              "offline-gw": {
                checkedAt: Date.now(),
                models: [
                  {
                    id: "cached-offline-model",
                    name: "Cached Offline Model",
                    api: "openai-completions",
                    provider: "offline-gw",
                    baseUrl: "http://127.0.0.1:1/v1",
                    reasoning: false,
                    input: ["text"],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 128_000,
                    maxTokens: 16_384,
                  },
                ],
              },
            },
            null,
            2,
          ),
          "utf8",
        );

        const listRun = await execFileAsync(
          piBin,
          [
            "--agent-dir",
            tmpAgentDir,
            "--no-extensions",
            "-e",
            BUNDLE_PATH,
            "--list-models",
            "offline-gw",
          ],
          {
            env: offlineEnv,
            timeout: 20_000,
          },
        );

        expect(listRun.stderr).not.toContain("Invalid models.json");
        expect(listRun.stderr).not.toContain("Error");
        expect(listRun.stdout).toContain("offline-gw");
        expect(listRun.stdout).toContain("cached-offline-model");
      } finally {
        rmSync(tmpAgentDir, { recursive: true, force: true });
      }
    },
  );
});
