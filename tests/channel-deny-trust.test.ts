import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-trust-deny-")));
  dirs.push(base);
  const root = join(base, "proj");
  const bin = join(base, "bin");
  const stateDir = join(base, "state");
  const otherStateDir = join(base, "other-state");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(otherStateDir, { recursive: true });
  const suf = process.platform === "win32" ? ".exe" : "";
  for (const name of ["koichi", "bun", "node", "git", "mycat"]) {
    writeFileSync(join(bin, name + suf), "stub");
  }
  return { root, bin, stateDir, otherStateDir };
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

describe("channel denies: koichi trust", () => {
  test("koichi trust and bun src/runtime/cli.ts trust are refused in build, smart and auto", () => {
    const { root, bin, stateDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const registry = createRegistry([runCmdTool, readFileTool, writeFileTool]);
      const base = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
      const cli = join(import.meta.dir, "..", "src", "runtime", "cli.ts");
      const tiers = [
        ["build", base],
        ["smart", { ...base, smart: true }],
        ["auto", { ...base, autoTier: true }],
      ] as const;
      withPath(bin, () => {
        for (const [tier, opts] of tiers) {
          for (const command of ["koichi trust", `bun ${cli} trust`, `bun ${cli} trust .`]) {
            const verdict = check("run_cmd", { command }, opts);
            expect([tier, command, verdict.verdict]).toEqual([tier, command, "deny"]);
            if (verdict.verdict === "deny") expect(verdict.reason).toContain("--state-dir");
          }
        }
      });
    } finally {
      db.close();
    }
  });
});
