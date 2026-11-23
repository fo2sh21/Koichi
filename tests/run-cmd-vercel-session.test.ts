import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";

const dirs: string[] = [];
let root = "";
let savedPath: string | undefined;

beforeAll(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-vercel-session-")));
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

const c = (cmd: string) => classifyCommand(cmd, { projectRoot: root });

describe("agent-browser --session is not an isolation flag", () => {
  test("--session snapshot classifies exactly like snapshot", () => {
    expect(c("agent-browser --session s1 snapshot")).toEqual(c("agent-browser snapshot"));
    expect(c("agent-browser --session=s1 snapshot")).toEqual(c("agent-browser snapshot"));
    expect(c("agent-browser snapshot --session s1")).toEqual(c("agent-browser snapshot"));
    expect(c("agent-browser --session s1 snapshot")).toEqual({
      effectClass: "process_spawn",
      readOnly: true,
      grantKey: "run_cmd:agent-browser snapshot",
      outsideWrite: false,
      runsProjectCode: false,
    });
  });

  test("--session click stays gui_action, --session open stays network_call", () => {
    expect(c("agent-browser --session s1 click @e1")).toEqual(c("agent-browser click @e1"));
    expect(c("agent-browser --session=s1 click @e1").effectClass).toBe("gui_action");
    expect(c("agent-browser --session s1 open https://example.com")).toEqual(c("agent-browser open https://example.com"));
    expect(c("agent-browser --session s1 open https://example.com").effectClass).toBe("network_call");
  });

  test("other browser isolation flags still make the stage opaque", () => {
    expect(c("agent-browser --profile p snapshot").effectClass).toBe("opaque");
    expect(c("agent-browser --namespace n snapshot").effectClass).toBe("opaque");
    expect(c("agent-browser --session s1 --profile p snapshot").effectClass).toBe("opaque");
  });

  test("agent-desktop --session is unchanged", () => {
    expect(c("agent-desktop --session s1 snapshot")).toMatchObject({ effectClass: "opaque", readOnly: false });
    expect(c("agent-desktop --session=s1 click @e1").effectClass).toBe("opaque");
  });

  test("gateway verdicts: --session snapshot and click allowed, open and --profile ask", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "vercel-session");
      const registry = createRegistry([runCmdTool]);
      const opts = { mode: "build" as const, projectRoot: root, db, runId: "vercel-session", registry };
      expect(check("run_cmd", { command: "agent-browser --session s1 snapshot" }, opts).verdict).toBe("allow");
      expect(check("run_cmd", { command: "agent-browser --session s1 click @e1" }, opts)).toMatchObject({
        verdict: "allow",
        effectiveEffectClass: "gui_action",
      });
      expect(check("run_cmd", { command: "agent-browser --session s1 open https://example.com" }, opts).verdict).toBe("ask");
      expect(check("run_cmd", { command: "agent-browser --profile p snapshot" }, opts).verdict).toBe("ask");
      expect(check("run_cmd", { command: "agent-desktop --session s1 snapshot" }, opts).verdict).toBe("ask");
    } finally {
      db.close();
    }
  });
});

describe("agent-browser session id/list are observe", () => {
  test("session id and session list are read-only process_spawn", () => {
    for (const cmd of ["agent-browser session id", "agent-browser session list"]) {
      expect(c(cmd)).toEqual({
        effectClass: "process_spawn",
        readOnly: true,
        grantKey: "run_cmd:agent-browser session",
        outsideWrite: false,
        runsProjectCode: false,
      });
    }
  });

  test("other session subcommands stay opaque", () => {
    for (const cmd of ["agent-browser session", "agent-browser session destroy", "agent-browser session save s.json"]) {
      expect([cmd, c(cmd).effectClass, c(cmd).readOnly]).toEqual([cmd, "opaque", false]);
    }
  });

  test("gateway verdicts: id/list allowed, destroy asks", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "vercel-session-sub");
      const registry = createRegistry([runCmdTool]);
      const build = { mode: "build" as const, projectRoot: root, db, runId: "vercel-session-sub", registry };
      const plan = { ...build, mode: "plan" as const };
      expect(check("run_cmd", { command: "agent-browser session id" }, build).verdict).toBe("allow");
      expect(check("run_cmd", { command: "agent-browser session list" }, build).verdict).toBe("allow");
      expect(check("run_cmd", { command: "agent-browser session id" }, plan).verdict).toBe("allow");
      expect(check("run_cmd", { command: "agent-browser session destroy" }, build).verdict).toBe("ask");
    } finally {
      db.close();
    }
  });
});
