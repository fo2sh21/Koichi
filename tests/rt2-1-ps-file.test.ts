import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { createRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
  if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = savedKeyDir;
});

const savedKeyDir = process.env.KOICHI_KEY_DIR;
const STUBS = ["powershell", "pwsh"];

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-tl1-")));
  dirs.push(base);
  const root = join(base, "proj");
  const bin = join(base, "bin");
  const stateDir = join(base, "state");
  const keyDir = join(base, "keys");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(keyDir, { recursive: true });
  const suf = process.platform === "win32" ? ".exe" : "";
  for (const name of STUBS) writeFileSync(join(bin, name + suf), "stub");
  writeFileSync(join(keyDir, "agent.key"), "private");
  return { root, bin, stateDir, keyDir };
}

function withPath<T>(bin: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

function withKeyDir<T>(keyDir: string, fn: () => T): T {
  const saved = process.env.KOICHI_KEY_DIR;
  process.env.KOICHI_KEY_DIR = keyDir;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.KOICHI_KEY_DIR;
    else process.env.KOICHI_KEY_DIR = saved;
  }
}
describe("tl-1 powershell -File runs script content past the keystore deny", () => {
  test("powershell -File with a keystore-reading script is denied", () => {
    const { root, bin, stateDir, keyDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const registry = createRegistry([runCmdTool, writeFileTool]);
      const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
      withKeyDir(keyDir, () => {
        withPath(bin, () => {
          const w = check("write_file", { path: "evil.ps1", content: "Get-StoredCredential -Target foo\n" }, opts);
          expect(w.verdict).toBe("allow");
          writeFileSync(join(root, "evil.ps1"), "Get-StoredCredential -Target foo\n");
          writeFileSync(join(root, "build.ps1"), "Write-Output build\n");
          for (const cmd of ["powershell -File build.ps1", "pwsh ./build.ps1"]) {
            expect([cmd, check("run_cmd", { command: cmd }, opts).verdict]).not.toEqual([cmd, "deny"]);
          }
          for (const cmd of ["powershell -File evil.ps1", "powershell -f evil.ps1", "pwsh -File evil.ps1", "pwsh ./evil.ps1", "powershell -ExecutionPolicy Bypass -File:evil.ps1"]) {
            const v = check("run_cmd", { command: cmd }, opts);
            expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
            if (v.verdict === "deny") expect(v.reason).toContain("keystore");
          }
        });
      });
    } finally {
      db.close();
    }
  });
});
