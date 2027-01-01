import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { channelDenyReason } from "../src/tools/run_cmd/channel-deny.ts";
import { parseCommand } from "../src/tools/run_cmd/parse.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const REPO = join(import.meta.dir, "..");
const CLI = join(REPO, "src", "runtime", "cli.ts");
const COMMANDS = ["mcp-serve", "connect", "disconnect"];
const made: string[] = [];

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-owncmd-")));
  made.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const otherDir = join(base, "other");
  for (const d of [root, stateDir, otherDir]) mkdirSync(d, { recursive: true });
  return { root, stateDir, otherDir };
}

function denyOf(command: string, stateDir: string, cwdAbs: string): string | null {
  const parsed = parseCommand(command);
  if (!parsed.ok) return `unparseable:${parsed.reason}`;
  for (const stage of parsed.chain.stages) {
    const reason = channelDenyReason(stage.argv, { stateDir, cwdAbs });
    if (reason !== null) return reason;
  }
  return null;
}

describe("run_cmd refuses Koichi's own connection commands", () => {
  test("plain, package runner, bun script, cmd, PowerShell and sh spellings are denied", () => {
    const { root, stateDir, otherDir } = scratch();
    const missed: string[] = [];
    for (const command of COMMANDS) {
      const spellings = [
        `koichi ${command}`,
        `koichi ${command} --state-dir ${otherDir}`,
        `koichi --state-dir ${otherDir} ${command}`,
        `npx koichi ${command}`,
        `npx -y koichi ${command}`,
        `bun ${CLI} ${command}`,
        `bun ${CLI} ${command} --state-dir ${otherDir}`,
        `bun ${CLI} --state-dir=${otherDir} ${command}`,
        `cmd /c koichi ${command}`,
        `cmd /c call koichi ${command}`,
        `powershell -Command "koichi ${command}"`,
        `powershell -Command "koichi ${command} --state-dir ${otherDir}"`,
        `sh -c "koichi ${command}"`,
        `sh -c "koichi ${command} --state-dir ${otherDir}"`,
      ];
      for (const spelling of spellings) {
        const reason = denyOf(spelling, stateDir, root);
        if (reason === null || reason.startsWith("unparseable:")) missed.push(`${command}: ${spelling} -> ${reason}`);
      }
    }
    expect(missed).toEqual([]);
  });

  test("the gateway denies these commands in build, smart and auto modes", () => {
    const { root, stateDir, otherDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const registry = defaultRegistry();
      for (const command of COMMANDS) {
        for (const text of [`koichi ${command} --state-dir ${otherDir}`, `npx -y koichi ${command}`, `sh -c "koichi ${command}"`]) {
          for (const extra of [{}, { smart: true }, { autoTier: true }]) {
            const v = check("run_cmd", { command: text }, { mode: "build", projectRoot: root, stateDir, db, runId: "r", registry, ...extra });
            expect([text, v.verdict]).toEqual([text, "deny"]);
          }
        }
      }
    } finally {
      db.close();
    }
  });

  test("other Koichi commands with another state folder stay allowed", () => {
    const { root, stateDir, otherDir } = scratch();
    expect(denyOf(`koichi doctor --state-dir ${otherDir}`, stateDir, root)).toBeNull();
    expect(denyOf(`bun ${CLI} skills list --state-dir=${otherDir}`, stateDir, root)).toBeNull();
  });
});
