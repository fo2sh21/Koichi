import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { channelDenyReason } from "../src/tools/run_cmd/channel-deny.ts";
import { parseCommand } from "../src/tools/run_cmd/parse.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const REPO = join(import.meta.dir, "..");
const CLI = join(REPO, "src", "runtime", "cli.ts");
const made: string[] = [];

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-chskills-")));
  made.push(base);
  const root = join(base, "proj");
  const bin = join(base, "bin");
  const stateDir = join(base, "state");
  const otherDir = join(base, "other");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  const suf = process.platform === "win32" ? ".exe" : "";
  for (const name of ["koichi", "bun", "npx", "pnpm", "yarn", "tsx", "ts-node"]) writeFileSync(join(bin, name + suf), "stub");
  return { root, bin, stateDir, otherDir };
}

function denyOf(command: string, stateDir: string, cwdAbs: string): string | null {
  const parsed = parseCommand(command);
  if (!parsed.ok) return `unparseable:${parsed.reason}`;
  return channelDenyReason(parsed.chain.stages[0]!.argv, { stateDir, cwdAbs });
}

const CHANGES = [
  "skills use alpha off",
  "skills pin alpha",
  "skills unpin alpha",
  "skills accept alpha",
  "skills pick alpha over beta",
];

function withPath<T>(bin: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

describe("channel denies: koichi skills changes", () => {
  test("every program spelling and runner prefix is refused for each changing subcommand", () => {
    const { root, stateDir, otherDir } = scratch();
    const rtCwd = join(REPO, "src", "runtime");
    const spellings = (change: string) => [
      `koichi ${change}`,
      `koichi. ${change}`,
      `koichi.exe. ${change}`,
      `bun ${CLI} ${change}`,
      `bun ${CLI}. ${change}`,
      `bun "${CLI} " ${change}`,
      `bun cli.ts ${change}`,
      `bun src/runtime/cli.ts ${change}`,
      `bun runtime/cli.ts ${change}`,
      `bun --cwd ${rtCwd} cli.ts ${change}`,
      `bun --cwd=${rtCwd} cli.ts ${change}`,
      `pnpm --dir ${rtCwd} exec tsx cli.ts ${change}`,
      `yarn -C ${rtCwd} cli.ts ${change}`,
      `npx tsx ${CLI} ${change}`,
      `tsx ${CLI} ${change}`,
      `ts-node ${CLI} ${change}`,
      `bun run -- koichi ${change}`,
      `bunx koichi ${change}`,
      `npx koichi ${change}`,
      `pnpm exec koichi ${change}`,
      `yarn koichi ${change}`,
      `bun run ${join(REPO, "bin", "koichi.ts")} ${change}`,
      `env koichi ${change}`,
      `command koichi ${change}`,
      `sh -c "koichi ${change}"`,
      `bash -c "koichi ${change}"`,
      `sudo -i koichi ${change}`,
      `koichi ${change} --state-dir ${stateDir}`,
      `koichi ${change} --state-dir ${stateDir}.`,
    ];
    const missed: string[] = [];
    for (const change of CHANGES) {
      for (const command of spellings(change)) {
        const cwd = command.includes("cli.ts ") && !command.includes("--cwd") && !command.includes("runtime/cli.ts ") && !command.includes("src/runtime/cli.ts") && command.startsWith("bun cli.ts")
          ? rtCwd
          : command.startsWith("bun runtime/cli.ts")
            ? join(REPO, "src")
            : root;
        if (denyOf(command, stateDir, cwd) === null) missed.push(command);
      }
    }
    expect(missed).toEqual([]);
    expect(denyOf(`bun ${CLI} skills accept alpha --state-dir=${otherDir}`, stateDir, root)).toBeNull();
    expect(denyOf(`koichi skills list --state-dir ${otherDir}`, stateDir, root)).toBeNull();
  });

  test("cmd and PowerShell wrappers are refused for changing subcommands", () => {
    const { root, stateDir, otherDir } = scratch();
    const denied = [
      `cmd /c k^oichi skills use alpha off`,
      `cmd /c call koichi skills pin alpha`,
      `cmd /c @koichi skills unpin alpha`,
      `cmd /c start /b koichi skills accept alpha`,
      `cmd /c koichi.exe. skills pick alpha over beta`,
      `powershell -c "Start-Process koichi 'skills accept alpha'"`,
      `pwsh -c "saps koichi 'skills pin alpha'"`,
      `powershell -c "& koichi skills use alpha off"`,
      `pwsh -c "Invoke-Expression 'koichi skills accept alpha'"`,
    ];
    expect(denied.filter((cmd) => denyOf(cmd, stateDir, root) === null)).toEqual([]);
    const allowed = [
      `cmd /c koichi skills list --state-dir ${otherDir}`,
      `powershell -c "Start-Process koichi 'skills show alpha --state-dir ${otherDir}'"`,
    ];
    expect(allowed.filter((cmd) => denyOf(cmd, stateDir, root) !== null)).toEqual([]);
  });

  test("changing commands are denied in build, smart and auto, while normal commands stay allowed", () => {
    const { root, bin, stateDir, otherDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const registry = defaultRegistry();
      withPath(bin, () => {
        for (const change of CHANGES) {
          const command = `koichi ${change}`;
          for (const extra of [{}, { smart: true }, { autoTier: true }]) {
            const v = check("run_cmd", { command }, { mode: "build", projectRoot: root, stateDir, db, runId: "r", registry, ...extra });
            expect([change, v.verdict]).toEqual([change, "deny"]);
          }
        }
        const allowed = [`koichi skills list --state-dir ${otherDir}`];
        for (const command of allowed) {
          const v = check("run_cmd", { command }, { mode: "build", projectRoot: root, stateDir, db, runId: "r", registry });
          expect([command, v.verdict]).not.toEqual([command, "deny"]);
        }
        for (const command of [
          'git commit -m "koichi skills use alpha off"',
          "grep koichi skills README.md",
          "echo koichi skills accept alpha",
          "bun test ./tests/skills-cmd.test.ts",
        ]) {
          expect([command, denyOf(command, stateDir, root)]).toEqual([command, null]);
        }
      });
    } finally {
      db.close();
    }
  });
});
