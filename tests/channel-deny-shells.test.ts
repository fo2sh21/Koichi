import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { recordAlwaysAllowGrant } from "../src/gateway/grants.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { channelDenyReason } from "../src/tools/run_cmd/channel-deny.ts";
import { parseCommand } from "../src/tools/run_cmd/parse.ts";

const REPO = join(import.meta.dir, "..");
const CLI = join(REPO, "src", "runtime", "cli.ts");

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-chshell-")));
  made.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const otherDir = join(base, "other");
  mkdirSync(root);
  mkdirSync(stateDir);
  mkdirSync(otherDir);
  return { root, stateDir, otherDir };
}

function denyOf(command: string, stateDir: string, cwdAbs: string): string | null {
  const parsed = parseCommand(command);
  if (!parsed.ok) return `unparseable:${parsed.reason}`;
  return channelDenyReason(parsed.chain.stages[0]!.argv, { stateDir, cwdAbs });
}

describe("channel-deny cmd and PowerShell unwrapping", () => {
  test("denies cmd caret escapes, call, start, @, and trailing-dot koichi", () => {
    const { root, stateDir } = scratch();
    const denied = [
      "cmd /c k^oichi outside approve mcp-server docs",
      "cmd /c k^o^i^c^h^i.exe. outside approve mcp-server docs",
      "cmd /c call koichi outside approve mcp-server docs",
      "cmd /c @koichi outside approve mcp-server docs",
      "cmd /c @call koichi outside approve mcp-server docs",
      "cmd /c start /b koichi outside approve mcp-server docs",
      'cmd /c start /wait /d . "" koichi outside approve mcp-server docs',
      "cmd /c koichi.exe. outside approve mcp-server docs",
      "cmd /c c^all @start /min koichi outside approve mcp-server docs",
    ];
    const missed = denied.filter((cmd) => denyOf(cmd, stateDir, root) === null);
    expect(missed).toEqual([]);
  });

  test("denies PowerShell Start-Process, saps, &, and Invoke-Expression with koichi", () => {
    const { root, stateDir } = scratch();
    const denied = [
      `powershell -c "Start-Process koichi 'outside approve mcp-server docs'"`,
      `powershell -c "Start-Process -FilePath koichi -ArgumentList 'outside approve'"`,
      `pwsh -c "saps koichi 'outside approve mcp-server docs'"`,
      `powershell -c "& koichi outside approve mcp-server docs"`,
      `pwsh -c "& 'koichi' outside approve"`,
      `powershell -c "Invoke-Expression 'koichi outside approve'"`,
      `pwsh -c "iex -Command 'koichi outside approve'"`,
      `powershell -c "Invoke-Expression 'Start-Process koichi'"`,
      `powershell -c "Start-Process -NoNewWindow -Wait koichi.exe."`,
    ];
    const missed = denied.filter((cmd) => denyOf(cmd, stateDir, root) === null);
    expect(missed).toEqual([]);
  });

  test("keeps harmless cmd and PowerShell commands and alternate --state-dir allowed", () => {
    const { root, stateDir, otherDir } = scratch();
    const allowed = [
      "cmd /c echo k^oichi",
      "cmd /c @echo off",
      "cmd /c call echo hi",
      `cmd /c koichi doctor --state-dir ${otherDir}`,
      `cmd /c call koichi doctor --state-dir=${otherDir}`,
      `powershell -c "Start-Process notepad.exe"`,
      `powershell -c "Start-Process koichi 'doctor --state-dir ${otherDir}'"`,
      `powershell -c "Invoke-Expression 'echo koichi'"`,
      `pwsh -c "saps grep 'koichi README.md'"`,
    ];
    const falselyDenied = allowed.filter((cmd) => denyOf(cmd, stateDir, root) !== null);
    expect(falselyDenied).toEqual([]);
  });

  test("denies all in-scope bypass forms in build, smart, and auto modes", () => {
    const { root, stateDir, otherDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const registry = defaultRegistry();
      recordAlwaysAllowGrant(db, "r", registry.version);
      const denied: Array<{ label: string; command: string; cwd: string }> = [
        { label: "dup state-dir live then other", command: `bun ${CLI} outside approve mcp-server docs --state-dir ${stateDir} --state-dir ${otherDir}`, cwd: root },
        { label: "state-dir trailing dot", command: `bun ${CLI} outside approve mcp-server docs --state-dir ${stateDir}.`, cwd: root },
        { label: "cwd src/runtime bun cli.ts", command: "bun cli.ts outside approve mcp-server docs", cwd: join(REPO, "src", "runtime") },
        { label: "cwd src bun runtime/cli.ts", command: "bun runtime/cli.ts outside approve mcp-server docs", cwd: join(REPO, "src") },
        { label: "bun --cwd src/runtime cli.ts", command: `bun --cwd ${join(REPO, "src", "runtime")} cli.ts outside approve mcp-server docs`, cwd: root },
        { label: "cli.ts trailing dot", command: `bun ${CLI}. outside approve mcp-server docs`, cwd: root },
        { label: "npx tsx cli.ts", command: `npx tsx ${CLI} outside approve mcp-server docs`, cwd: root },
        { label: "bun run -- koichi", command: "bun run -- koichi outside approve mcp-server docs", cwd: root },
        { label: "cmd /c k^oichi", command: "cmd /c k^oichi outside approve mcp-server docs", cwd: root },
        { label: "cmd /c call koichi", command: "cmd /c call koichi outside approve mcp-server docs", cwd: root },
        { label: "cmd /c koichi.exe.", command: "cmd /c koichi.exe. outside approve mcp-server docs", cwd: root },
        { label: "powershell Start-Process koichi", command: `powershell -c "Start-Process koichi 'outside approve mcp-server docs'"`, cwd: root },
      ];
      const missed: string[] = [];
      for (const c of denied) {
        const cd = denyOf(c.command, stateDir, c.cwd);
        const vBuild = check("run_cmd", { command: c.command, cwd: c.cwd }, { mode: "build", projectRoot: c.cwd, stateDir, db, runId: "r", registry });
        const vSmart = check("run_cmd", { command: c.command, cwd: c.cwd }, { mode: "build", smart: true, projectRoot: c.cwd, stateDir, db, runId: "r", registry });
        const vAuto = check("run_cmd", { command: c.command, cwd: c.cwd }, { mode: "build", autoTier: true, projectRoot: c.cwd, stateDir, db, runId: "r", registry });
        if (cd === null || vBuild.verdict !== "deny" || vSmart.verdict !== "deny" || vAuto.verdict !== "deny") {
          missed.push(`${c.label}: channelDeny=${cd} build=${vBuild.verdict} smart=${vSmart.verdict} auto=${vAuto.verdict}`);
        }
      }
      expect(missed).toEqual([]);
      // state-dir=<other> is now safe because cli.ts parses = syntax identically to the guard.
      expect(denyOf(`bun ${CLI} outside approve mcp-server docs --state-dir=${otherDir}`, stateDir, root)).toBeNull();
    } finally {
      db.close();
    }
  });
});
