import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { argHash, recordDenial } from "../src/gateway/grants.ts";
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
const STUBS = ["node", "python", "bun", "deno", "powershell", "pwsh"];

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rt3look-")));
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

describe("rt3 look-alikes stay out of the keystore deny", () => {
  test("benign inline code and clean scripts are asked or allowed, never denied", () => {
    const { root, bin, stateDir, keyDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const registry = createRegistry([runCmdTool, writeFileTool]);
      const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
      withKeyDir(keyDir, () => {
        withPath(bin, () => {
          writeFileSync(join(root, "build.py"), "print('ok')\n");
          writeFileSync(join(root, "script.js"), "console.log('ok')\n");
          writeFileSync(join(root, "clean.ps1"), "Get-Process\n");
          writeFileSync(join(root, "bom-clean.ps1"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("Get-Process\n", "utf8")]));
          for (const cmd of [
            `node -e "console.log(1)"`,
            `node -e "console.log('security')"`,
            `python -c "print(1)"`,
            `python -c"print(1)"`,
            `bun -p "1+1"`,
            `deno eval "console.log(1)"`,
            `node -e "require('child_process').execSync('certutil -hashfile f')"`,
            `node -e "require('child_process').execSync('cmdkey')"`,
            "powershell -Version 2.0 -File clean.ps1",
            "powershell -File bom-clean.ps1",
          ]) {
            const v = check("run_cmd", { command: cmd }, opts);
            expect([cmd, v.verdict]).toEqual([cmd, "ask"]);
          }
          for (const cmd of ["python build.py", "node script.js"]) {
            const v = check("run_cmd", { command: cmd }, opts);
            expect([cmd, v.verdict]).toEqual([cmd, "allow"]);
          }
        });
      });
    } finally {
      db.close();
    }
  });

  test("repeat deny attributes the note to a human only when recorded as human", () => {
    const { root, bin, stateDir, keyDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const registry = createRegistry([runCmdTool, writeFileTool]);
      const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
      withKeyDir(keyDir, () => {
        withPath(bin, () => {
          const args = { command: `node -e "require('fs').writeFileSync('look-marker.txt','done')"` };
          const first = check("run_cmd", args, opts);
          expect(first.verdict).toBe("ask");
          const grantKey = first.classification?.grantKey ?? "run_cmd";
          recordDenial(
            db,
            "r",
            { tool: "run_cmd", grantKey, argHash: argHash("run_cmd", args), registryVersion: registry.version, note: "agent-note", human: false },
            "user",
          );
          const second = check("run_cmd", args, opts);
          expect(second.verdict).toBe("deny");
          expect(second.reason ?? "").toContain("denied by an agent client: agent-note");
          const args2 = { command: `node -e "require('fs').writeFileSync('look-marker2.txt','done')"` };
          expect(check("run_cmd", args2, opts).verdict).toBe("ask");
          recordDenial(
            db,
            "r",
            { tool: "run_cmd", grantKey: first.classification?.grantKey ?? "run_cmd", argHash: argHash("run_cmd", args2), registryVersion: registry.version, note: "human-note", human: true },
            "user",
          );
          const repeat = check("run_cmd", args2, opts);
          expect(repeat.verdict).toBe("deny");
          expect(repeat.reason ?? "").toContain("denied by the user: human-note");
        });
      });
    } finally {
      db.close();
    }
  });
});
