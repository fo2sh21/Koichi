import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  closeLanguageServers,
  setDefaultMaxServers,
  type LspLaunchSpec,
} from "../src/index/lsp/manager.ts";
import { serverRow } from "../src/index/lsp/registry.ts";
import { openEngineLspForProject } from "../src/runtime/lsp-home.ts";

const FAKE_SERVER = resolve(import.meta.dir, "fixtures", "lsp", "fake-server.mjs");
const temps: string[] = [];

function makeTemp() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "koichi-lsp-limit-")));
  temps.push(base);
  const root = join(base, "proj");
  const root2 = join(base, "proj2");
  const stateDir = join(base, "state");
  const userPath = join(base, "config.json");
  for (const d of [root, root2, stateDir]) mkdirSync(d, { recursive: true });
  return { base, root, root2, stateDir, userPath };
}

function makeLaunch(stateDir: string): LspLaunchSpec {
  return {
    row: serverRow("tsgo")!,
    resolved: {
      ok: true,
      file: process.execPath,
      args: [FAKE_SERVER, "--mode=pull"],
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
  await closeLanguageServers();
  setDefaultMaxServers(undefined);
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("codeGraph.lsp.maxServers", () => {
  test("limits the servers started through the engine", async () => {
    const { root, root2, stateDir, userPath } = makeTemp();
    writeFileSync(userPath, JSON.stringify({ codeGraph: { lsp: { maxServers: 1 } } }), "utf8");
    const file1 = join(root, "a.ts");
    const file2 = join(root2, "b.ts");
    writeFileSync(file1, "const a = 1;\n");
    writeFileSync(file2, "const b = 1;\n");

    const lsp = openEngineLspForProject({ stateDir, projectRoot: root, userPath })!;
    expect(lsp.config.maxServers).toBe(1);
    lsp.manager.touch({ server: makeLaunch(stateDir), root, abs: file1 });
    await waitFor(() => lsp.manager.status().some((s) => s.state === "ready"));
    lsp.manager.touch({ server: makeLaunch(stateDir), root: root2, abs: file2 });
    expect(lsp.manager.status()).toHaveLength(1);
    expect(lsp.manager.status()[0]?.root.toLowerCase()).toBe(root.toLowerCase());
  });
});
