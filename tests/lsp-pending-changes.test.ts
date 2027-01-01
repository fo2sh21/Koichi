import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const base = mkdtempSync(join(tmpdir(), "koichi-lsp-changes-"));
  temps.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  const aux = join(base, "aux");
  for (const d of [root, state, aux]) mkdirSync(d, { recursive: true });
  return { root, state, aux };
}

function makeLaunch(stateDir: string, aux: string): LspLaunchSpec {
  return {
    row: serverRow("tsgo")!,
    resolved: {
      ok: true,
      file: process.execPath,
      args: [FAKE_SERVER, "--mode=pull", `--log=${join(aux, "lsp.log")}`],
      program: FAKE_SERVER,
    },
    stateDir,
  };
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

describe("watched file changes", () => {
  test("a file deleted then created while starting stays tracked", async () => {
    const { root, state, aux } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "export const a = 1;\n", "utf8");
    const mgr = createLspManager();
    managers.push(mgr);
    mgr.touch({ server: makeLaunch(state, aux), root, abs: fileA });
    expect(mgr.status()[0]?.state).toBe("starting");
    mgr.filesChanged(root, [{ abs: fileA, type: "deleted" }]);
    mgr.filesChanged(root, [{ abs: fileA, type: "created" }]);
    await waitFor(() => mgr.status()[0]?.state === "ready" && mgr.status()[0]?.openDocs === 1);
    expect(mgr.status()[0]?.openDocs).toBe(1);
  });

  test("delete then create for a ready server does not close the tracked file", async () => {
    const { root, state, aux } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "export const a = 1;\n", "utf8");
    const mgr = createLspManager();
    managers.push(mgr);
    mgr.touch({ server: makeLaunch(state, aux), root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "ready" && mgr.status()[0]?.openDocs === 1);

    mgr.filesChanged(root, [
      { abs: fileA, type: "deleted" },
      { abs: fileA, type: "created" },
    ]);
    expect(mgr.status()[0]?.openDocs).toBe(1);

    mgr.filesChanged(root, [{ abs: fileA, type: "deleted" }]);
    expect(mgr.status()[0]?.openDocs).toBe(0);
  });
});
