import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createLspManager,
  type LspLaunchSpec,
  type LspManager,
} from "../src/index/lsp/manager.ts";
import { serverRow } from "../src/index/lsp/registry.ts";

const FAKE_SERVER = resolve(import.meta.dir, "fixtures", "lsp", "fake-server.mjs");
const temps: string[] = [];
const managers: LspManager[] = [];

function makeTemp(): { root: string; state: string; aux: string } {
  const base = mkdtempSync(join(tmpdir(), "koichi-lsp-restart-"));
  temps.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  const aux = join(base, "aux");
  for (const d of [root, state, aux]) mkdirSync(d, { recursive: true });
  return { root, state, aux };
}

function makeLaunch(stateDir: string, args: string[]): LspLaunchSpec {
  return {
    row: serverRow("tsgo")!,
    resolved: { ok: true, file: process.execPath, args: [FAKE_SERVER, ...args], program: FAKE_SERVER },
    stateDir,
  };
}

function makeManager(): LspManager {
  const mgr = createLspManager({ maxRestarts: 2, backoffMs: () => 10 });
  managers.push(mgr);
  return mgr;
}

function starts(path: string): number {
  return existsSync(path) ? Number(readFileSync(path, "utf8").trim()) : 0;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timed out waiting for condition");
}

afterEach(async () => {
  while (managers.length > 0) await managers.pop()!.close();
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("failed language servers stay failed", () => {
  test("after stopServer and stopServersByName, until the launch spec changes", async () => {
    const { root, state, aux } = makeTemp();
    const fileA = join(root, "a.ts");
    const countFile = join(aux, "starts.txt");
    writeFileSync(fileA, "export const a = 1;\n", "utf8");
    const mgr = makeManager();
    const spec = makeLaunch(state, ["--crash", `--count-file=${countFile}`]);
    mgr.touch({ server: spec, root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "failed");
    expect(starts(countFile)).toBe(3);

    await mgr.stopServer("tsgo", root);
    mgr.touch({ server: spec, root, abs: fileA });
    expect(mgr.status()).toEqual([]);
    expect(starts(countFile)).toBe(3);

    const changed = makeLaunch(state, ["--crash", "--mode=pull", `--count-file=${countFile}`]);
    mgr.touch({ server: changed, root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "failed");
    expect(mgr.status()[0]?.restarts).toBe(3);
    expect(starts(countFile)).toBe(6);

    await mgr.stopServersByName("tsgo", "stopped");
    mgr.touch({ server: changed, root, abs: fileA });
    expect(mgr.status()).toEqual([]);
    expect(starts(countFile)).toBe(6);
  });

  test("a revoked server starts with a fresh count after approval", async () => {
    const { root, state, aux } = makeTemp();
    const fileA = join(root, "a.ts");
    const countFile = join(aux, "starts.txt");
    writeFileSync(fileA, "export const a = 1;\n", "utf8");
    const mgr = makeManager();
    const spec = makeLaunch(state, ["--crash", `--count-file=${countFile}`]);
    mgr.touch({ server: spec, root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "failed");
    expect(starts(countFile)).toBe(3);

    await mgr.stopServersByName("tsgo", "revoked");
    mgr.touch({ server: spec, root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "failed");
    expect(mgr.status()[0]?.restarts).toBe(3);
    expect(starts(countFile)).toBe(6);
  });
});
