import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { appendEvent, openLog, startRun, type LogEvent } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";

const dirs: string[] = [];
let root = "";
let savedPath: string | undefined;

beforeAll(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-vercel-closeapp-")));
  dirs.push(base);
  root = join(base, "proj");
  const bin = join(base, "bin");
  for (const d of [root, bin]) mkdirSync(d, { recursive: true });
  for (const name of ["agent-browser", "agent-desktop", "agent-browser.exe", "agent-desktop.exe"]) {
    writeFileSync(join(bin, name), "stub");
  }
  savedPath = process.env.PATH;
  process.env.PATH = [bin, savedPath ?? ""].join(delimiter);
});

afterAll(() => {
  if (savedPath !== undefined) process.env.PATH = savedPath;
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function launchOutput(app: string, ok: boolean): string {
  return JSON.stringify({ version: "2.6", ok, command: "launch", data: { app, pid: 22436 } });
}

function logLaunch(
  db: ReturnType<typeof openLog>,
  runId: string,
  command: string,
  cliStdout: string,
  dispatchOk = true,
): void {
  const prop: LogEvent = appendEvent(db, runId, "tool.proposed", { nodeId: "n1", tool: "run_cmd", args: { command } }, { actor: "model" });
  appendEvent(
    db,
    runId,
    "tool.result",
    {
      nodeId: "n1",
      proposalId: prop.id,
      tool: "run_cmd",
      ok: dispatchOk,
      output: { exitCode: 0, output: cliStdout, truncated: false, durationMs: 1 },
    },
    { actor: "tool" },
  );
}

describe("agent-desktop close-app asks unless this run launched the app", () => {
  test("asks with no prior launch in build, allows in auto like allow-all", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "close-fresh");
      const registry = createRegistry([runCmdTool]);
      const build = { mode: "build" as const, projectRoot: root, db, runId: "close-fresh", registry };
      expect(check("run_cmd", { command: "agent-desktop close-app Notepad" }, build)).toMatchObject({
        verdict: "ask",
        effectiveEffectClass: "persistent_effect",
      });
      expect(check("run_cmd", { command: "agent-desktop close-app Notepad --force" }, build).verdict).toBe("ask");
      const auto = { ...build, autoTier: true };
      expect(check("run_cmd", { command: "agent-desktop close-app Notepad" }, auto)).toMatchObject({
        verdict: "allow",
        autoApprovedBy: "auto-tier",
        effectiveEffectClass: "persistent_effect",
      });
    } finally {
      db.close();
    }
  });

  test("asks without db/runId", () => {
    const registry = createRegistry([runCmdTool]);
    expect(check("run_cmd", { command: "agent-desktop close-app Notepad" }, { mode: "build", projectRoot: root, registry })).toMatchObject({
      verdict: "ask",
      effectiveEffectClass: "persistent_effect",
    });
  });

  test("allowed after a logged successful launch of the same app, any case or .exe form", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "close-launched");
      logLaunch(db, "close-launched", "agent-desktop launch Notepad", launchOutput("notepad.exe", true));
      const registry = createRegistry([runCmdTool]);
      const build = { mode: "build" as const, projectRoot: root, db, runId: "close-launched", registry };
      for (const target of ["Notepad", "notepad", "notepad.exe", "NOTEPAD.EXE"]) {
        expect([target, check("run_cmd", { command: `agent-desktop close-app ${target}` }, build).verdict]).toEqual([target, "allow"]);
      }
      expect(check("run_cmd", { command: "agent-desktop close-app Notepad --force" }, build).verdict).toBe("allow");
      const auto = { ...build, autoTier: true };
      expect(check("run_cmd", { command: "agent-desktop close-app notepad" }, auto).verdict).toBe("allow");
    } finally {
      db.close();
    }
  });

  test("asks when the launched app differs", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "close-other");
      logLaunch(db, "close-other", "agent-desktop launch Safari", launchOutput("Safari", true));
      const registry = createRegistry([runCmdTool]);
      const build = { mode: "build" as const, projectRoot: root, db, runId: "close-other", registry };
      expect(check("run_cmd", { command: "agent-desktop close-app Notepad" }, build).verdict).toBe("ask");
    } finally {
      db.close();
    }
  });

  test("asks when the launch failed", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "close-failed");
      logLaunch(db, "close-failed", "agent-desktop launch Notepad", launchOutput("notepad.exe", false));
      logLaunch(db, "close-failed", "agent-desktop launch Calc", "crashed without json");
      const registry = createRegistry([runCmdTool]);
      const build = { mode: "build" as const, projectRoot: root, db, runId: "close-failed", registry };
      expect(check("run_cmd", { command: "agent-desktop close-app Notepad" }, build).verdict).toBe("ask");
      expect(check("run_cmd", { command: "agent-desktop close-app Calc" }, build).verdict).toBe("ask");
    } finally {
      db.close();
    }
  });

  test("non-close-app desktop commands are unaffected", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "close-unaffected");
      const registry = createRegistry([runCmdTool]);
      const build = { mode: "build" as const, projectRoot: root, db, runId: "close-unaffected", registry };
      expect(check("run_cmd", { command: "agent-desktop launch Notepad" }, build).verdict).toBe("allow");
      expect(check("run_cmd", { command: "agent-desktop snapshot" }, build).verdict).toBe("allow");
    } finally {
      db.close();
    }
  });
});
