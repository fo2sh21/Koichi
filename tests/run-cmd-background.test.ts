import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { isPidAlive } from "../src/core/state-dir.ts";
import { check } from "../src/gateway/gateway.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { runProcsCommand } from "../src/runtime/cli-procs.ts";
import { recordAlwaysAllowGrant } from "../src/gateway/grants.ts";
import { BG_RING_CAP, killRunBackgroundProcesses } from "../src/tools/run_cmd/background.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { createRegistry } from "../src/tools/registry.ts";
import type { ToolContext } from "../src/tools/contracts.ts";

const EXE = process.platform === "win32" ? ".EXE" : "";
const dirs: string[] = [];
let savedPath: string | undefined;
let root = "";
let bin = "";
let stateDir = "";

type BgResult = { handle: string; pid: number; background: string; command?: string; output?: string; alive?: boolean; exitCode?: number | null; truncated?: boolean; stopped?: boolean; reason?: string };

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for background condition");
    await Bun.sleep(25);
  }
}

function ctxFor(runId: string): ToolContext {
  return { projectRoot: root, runId, stateDir };
}

async function start(command: string, runId: string, extra?: Record<string, unknown>): Promise<BgResult> {
  return (await runCmdTool.run({ command, background: "run", ...(extra ?? {}) }, ctxFor(runId))) as unknown as BgResult;
}

async function read(handle: string, runId: string, tail?: number): Promise<BgResult> {
  const args: Record<string, unknown> = { readHandle: handle };
  if (tail !== undefined) args.tail = tail;
  return (await runCmdTool.run(args, ctxFor(runId))) as unknown as BgResult;
}

beforeAll(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-runcmd-bg-")));
  dirs.push(base);
  root = join(base, "proj");
  bin = join(base, "bin");
  stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, "tick.mjs"), "process.stdout.write(\"READY\\n\");\nlet n = 0;\nsetInterval(() => { n += 1; process.stdout.write(`tick-${n}\\n`); }, 50);\n");
  writeFileSync(join(root, "quick.mjs"), "process.stdout.write(\"quick-done\\n\");\n");
  writeFileSync(join(root, "flood.mjs"), "process.stdout.write(\"q\".repeat(400 * 1024));\n");
  const nodeLink = join(bin, `node${EXE}`);
  try {
    linkSync(process.execPath, nodeLink);
  } catch {
    copyFileSync(process.execPath, nodeLink);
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

describe("run_cmd background processes", () => {
  test("run start, read, tail and stop", async () => {
    const s = await start("node tick.mjs", "bg-t1");
    expect(s.background).toBe("run");
    expect(typeof s.handle).toBe("string");
    expect(s.pid).toBeGreaterThan(0);
    expect(isPidAlive(s.pid)).toBe(true);
    await waitFor(async () => ((await read(s.handle, "bg-t1")).output ?? "").includes("READY"));
    const full = await read(s.handle, "bg-t1");
    expect(full.alive).toBe(true);
    expect(full.exitCode).toBeNull();
    await waitFor(async () => ((await read(s.handle, "bg-t1")).output ?? "").includes("tick-5"));
    const tailed = await read(s.handle, "bg-t1", 2);
    const tailLines = tailed.output!.split(String.fromCharCode(10));
    expect(tailLines[0]).toMatch(/^\.\.\. \[truncated: showing last 2 of \d+ lines\] \.\.\.$/);
    expect(tailLines.length).toBe(3);
    const stopped = (await runCmdTool.run({ stopHandle: s.handle }, ctxFor("bg-t1"))) as unknown as BgResult;
    expect(stopped.stopped).toBe(true);
    expect(stopped.reason).toBe("stopHandle");
    expect(isPidAlive(s.pid)).toBe(false);
    await expect(runCmdTool.run({ readHandle: s.handle }, ctxFor("bg-t1"))).rejects.toThrow("unknown background handle");
  });

  test("run handles are scoped to the starting run", async () => {
    const s = await start("node tick.mjs", "bg-scope-a");
    await expect(runCmdTool.run({ readHandle: s.handle }, ctxFor("bg-scope-b"))).rejects.toThrow("unknown background handle");
    await expect(runCmdTool.run({ stopHandle: s.handle }, ctxFor("bg-scope-b"))).rejects.toThrow("unknown background handle");
    const stopped = (await runCmdTool.run({ stopHandle: s.handle }, ctxFor("bg-scope-a"))) as unknown as BgResult;
    expect(stopped.stopped).toBe(true);
  });

  test("run cleanup kills the processes of an ended run", async () => {
    const s = await start("node tick.mjs", "bg-clean");
    expect(isPidAlive(s.pid)).toBe(true);
    const stopped = await killRunBackgroundProcesses("bg-clean");
    expect(stopped.map((e) => e.handle)).toContain(s.handle);
    expect(isPidAlive(s.pid)).toBe(false);
    await expect(runCmdTool.run({ readHandle: s.handle }, ctxFor("bg-clean"))).rejects.toThrow("unknown background handle");
  });

  test("a quick background command records its exit", async () => {
    const s = await start("node quick.mjs", "bg-quick");
    await waitFor(async () => (await read(s.handle, "bg-quick")).alive === false);
    const r = await read(s.handle, "bg-quick");
    expect(r.alive).toBe(false);
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("quick-done");
  });

  test("the ring keeps the tail of big output", async () => {
    const s = await start("node flood.mjs", "bg-flood");
    await waitFor(async () => (await read(s.handle, "bg-flood")).alive === false);
    const r = await read(s.handle, "bg-flood");
    expect(r.truncated).toBe(true);
    expect(r.output!.length).toBe(BG_RING_CAP);
    await runCmdTool.run({ stopHandle: s.handle }, ctxFor("bg-flood"));
  });

  test("input validation keeps the three forms apart", () => {
    expect(runCmdTool.validate({ command: "node quick.mjs", readHandle: "h" }, root)).toBe(
      "exactly one of command, readHandle, stopHandle is required",
    );
    expect(runCmdTool.validate({ command: "node quick.mjs", stopHandle: "h" }, root)).toBe(
      "exactly one of command, readHandle, stopHandle is required",
    );
    expect(runCmdTool.validate({ background: "detached" }, root)).toBe("command must be a non-empty string");
    expect(runCmdTool.validate({ stopHandle: "h", background: "run" }, root)).toBe("background requires command");
    expect(runCmdTool.validate({ tail: 10 }, root)).toBe("tail requires readHandle");
    expect(runCmdTool.validate({ readHandle: "h", tail: 10 }, root)).toBeNull();
    expect(runCmdTool.validate({ command: "node quick.mjs", background: "run" }, root)).toBeNull();
  });

  test("detached survives run cleanup and is recorded on disk", async () => {
    const runId = "bg-detached-a";
    const s = (await runCmdTool.run({ command: "node tick.mjs", background: "detached" }, ctxFor(runId))) as unknown as BgResult;
    expect(s.background).toBe("detached");
    const file = join(stateDir, "processes.json");
    expect(existsSync(file)).toBe(true);
    const records = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[];
    const rec = records.find((r) => r.handle === s.handle) as Record<string, unknown> | undefined;
    expect(rec).toBeDefined();
    expect(rec!.pid).toBe(s.pid);
    expect(rec!.runId).toBe(runId);
    expect(rec!.command).toBe("node tick.mjs");
    expect(rec!.cwd).toBe(root);
    expect(typeof rec!.startedAtMs).toBe("number");
    expect(typeof rec!.image).toBe("string");
    const cleaned = await killRunBackgroundProcesses(runId);
    expect(cleaned).toEqual([]);
    expect(isPidAlive(s.pid)).toBe(true);
    await waitFor(async () => (((await read(s.handle, "bg-detached-b")) as BgResult).output ?? "").includes("READY"));
    const other = await read(s.handle, "bg-detached-b");
    expect(other.output).toContain("READY");
    const stopped = (await runCmdTool.run({ stopHandle: s.handle }, ctxFor("bg-detached-b"))) as unknown as BgResult;
    expect(stopped.stopped).toBe(true);
    expect(isPidAlive(s.pid)).toBe(false);
    const after = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[];
    expect(after.find((r) => r.handle === s.handle)).toBeUndefined();
  });

  test("plan mode denies spawns but allows readHandle", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "bg-plan");
      const registry = createRegistry([runCmdTool]);
      const plan = { mode: "plan" as const, projectRoot: root, db, runId: "bg-plan", registry };
      expect(check("run_cmd", { command: "node quick.mjs", background: "detached" }, plan).verdict).toBe("deny");
      expect(check("run_cmd", { command: "node quick.mjs", background: "run" }, plan).verdict).toBe("deny");
      expect(check("run_cmd", { stopHandle: "bg-x" }, plan).verdict).toBe("deny");
      expect(check("run_cmd", { readHandle: "bg-x" }, plan).verdict).toBe("allow");
    } finally {
      db.close();
    }
  });

  test("detached asks in build mode and allow-all covers it", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "bg-ask");
      const registry = createRegistry([runCmdTool]);
      const opts = { mode: "build" as const, projectRoot: root, db, runId: "bg-ask", registry };
      const asked = check("run_cmd", { command: "node quick.mjs", background: "detached" }, opts);
      expect(asked.verdict).toBe("ask");
      expect(asked.classification!.effectClass).toBe("persistent_effect");
      recordAlwaysAllowGrant(db, "bg-ask", registry.version);
      const wide = check("run_cmd", { command: "node quick.mjs", background: "detached" }, opts);
      expect(wide.verdict).toBe("allow");
      expect(wide.autoApprovedBy).toBe("allow-all");
    } finally {
      db.close();
    }
  });

  test("auto mode refuses detached with detached_blocked", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-runcmd-bgauto-")));
    dirs.push(base);
    const db = openLog(join(base, "runs.db"));
    try {
      const registry = createRegistry([runCmdTool]);
      const manifest = {
        ...buildDirectGraph({
          id: "bg-auto",
          tool: "run_cmd",
          args: { command: "node quick.mjs", background: "detached" },
          planEnvelope: { allowedTools: ["run_cmd"], maxEffectClass: "persistent_effect" as const, allowOutsideRoot: false },
        }),
        tier: "auto" as const,
      };
      const out = await runGraph(db, "bg-auto", manifest, { mode: "build", projectRoot: root, stateDir: join(base, "state"), registry, approvePlan: true });
      expect(out.status).toBe("failed");
      expect(JSON.stringify(out)).toContain("detached_blocked");
      const events = readRun(db, "bg-auto");
      expect(events.filter((e) => e.kind === "tool.denied").map((e) => JSON.stringify(e.payload))).toEqual(
        expect.arrayContaining([expect.stringContaining("detached_blocked")]),
      );
    } finally {
      db.close();
    }
  });

  test("a graph run kills its run processes on pause and on failure", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-runcmd-bgrun-")));
    dirs.push(base);
    const toolbin = join(base, "toolbin");
    mkdirSync(toolbin, { recursive: true });
    copyFileSync(process.execPath, join(toolbin, `node${EXE}`));
    const prevPath = process.env.PATH;
    process.env.PATH = [toolbin, prevPath ?? ""].join(delimiter);
    const dbPath = join(base, "runs.db");
    const db = openLog(dbPath);
    try {
      const registry = createRegistry([runCmdTool]);
      let hookPass = true;
      const hooks = new Map([["bg-ok", async () => (hookPass ? { passed: true as const } : { passed: false as const, detail: "bg-no" })]]);
      const manifestFor = (id: string) =>
        buildDirectGraph({
          id,
          tool: "run_cmd",
          args: { command: "node tick.mjs", background: "run" },
          planEnvelope: { allowedTools: ["run_cmd"], maxEffectClass: "process_spawn" as const, allowOutsideRoot: false },
          verify: { verifierKind: "host_hook", hookName: "bg-ok", path: join(root, "tick.mjs") },
        });
      const graphOpts = {
        mode: "build" as const,
        projectRoot: root,
        stateDir: join(base, "state"),
        registry,
        approvePlan: true,
        outsideRootPolicy: { allowedRoots: [base], allowReads: true },
        verifierHooks: hooks,
      };
      const paused = await runGraph(db, "bg-run-pause", manifestFor("bg-run-pause"), graphOpts);
      expect(paused.status).toBe("paused");
      const pauseEvents = readRun(db, "bg-run-pause");
      const pauseStarted = pauseEvents.filter((e) => e.kind === "process.started");
      const pauseStopped = pauseEvents.filter((e) => e.kind === "process.stopped");
      expect(pauseStarted).toHaveLength(1);
      expect(pauseStopped).toHaveLength(1);
      const pausePayload = JSON.parse(pauseStarted[0]!.payload) as { handle: string; pid: number; background: string };
      expect(pausePayload.background).toBe("run");
      expect(isPidAlive(pausePayload.pid)).toBe(false);
      expect(JSON.parse(pauseStopped[0]!.payload)).toEqual(expect.objectContaining({ handle: pausePayload.handle, reason: "run_paused" }));
      expect(verifyProjections(db, "bg-run-pause")).toEqual(expect.objectContaining({ ok: true }));
      hookPass = false;
      const failed = await runGraph(db, "bg-run-fail", manifestFor("bg-run-fail"), graphOpts);
      expect(failed.status).toBe("failed");
      const failEvents = readRun(db, "bg-run-fail");
      const failStarted = failEvents.filter((e) => e.kind === "process.started");
      const failStopped = failEvents.filter((e) => e.kind === "process.stopped");
      expect(failStarted).toHaveLength(1);
      expect(failStopped).toHaveLength(1);
      const failPayload = JSON.parse(failStarted[0]!.payload) as { handle: string; pid: number };
      expect(isPidAlive(failPayload.pid)).toBe(false);
      expect(JSON.parse(failStopped[0]!.payload)).toEqual(expect.objectContaining({ handle: failPayload.handle, reason: "run_ended" }));
      expect(verifyProjections(db, "bg-run-fail")).toEqual(expect.objectContaining({ ok: true }));
    } finally {
      process.env.PATH = prevPath;
      db.close();
    }
  });

  test("procs list and stop manage detached processes", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-runcmd-bgcli-")));
    dirs.push(base);
    const runId = "bg-cli";
    const cliState = join(base, "state");
    const db = openLog(join(base, "runs.db"));
    try {
      startRun(db, runId);
      const s = (await runCmdTool.run({ command: "node tick.mjs", background: "detached" }, { projectRoot: root, runId, stateDir: cliState })) as unknown as BgResult;
      const listed = await runProcsCommand(["list"], { stateDir: cliState, db });
      expect(listed.exitCode).toBe(0);
      const rows = listed.output as { handle: string; pid: number; runId: string; command: string; alive: boolean }[];
      expect(rows.find((r) => r.handle === s.handle)).toEqual(
        expect.objectContaining({ pid: s.pid, runId, command: "node tick.mjs", alive: true }),
      );
      const res = await runProcsCommand(["stop", s.handle], { stateDir: cliState, db });
      expect(res.exitCode).toBe(0);
      expect(isPidAlive(s.pid)).toBe(false);
      const relisted = (await runProcsCommand(["list"], { stateDir: cliState, db })).output as unknown[];
      expect(relisted).toEqual([]);
      const events = readRun(db, runId);
      expect(events.filter((e) => e.kind === "process.stopped").map((e) => e.payload)).toEqual(
        expect.arrayContaining([expect.stringContaining("procs_stop")]),
      );
    } finally {
      db.close();
    }
  });

  test("procs stop refuses a reused pid with a different image", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-runcmd-bgreuse-")));
    dirs.push(base);
    const runId = "bg-reuse";
    const cliState = join(base, "state");
    const db = openLog(join(base, "runs.db"));
    try {
      startRun(db, runId);
      const s = (await runCmdTool.run({ command: "node tick.mjs", background: "detached" }, { projectRoot: root, runId, stateDir: cliState })) as unknown as BgResult;
      const file = join(cliState, "processes.json");
      const records = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[];
      const tampered = records.map((r) => (r.handle === s.handle ? { ...r, image: "definitely-not-this-image" } : r));
      writeFileSync(file, JSON.stringify(tampered, null, 2));
      await expect(runProcsCommand(["stop", s.handle], { stateDir: cliState, db })).rejects.toThrow("image mismatch");
      expect(isPidAlive(s.pid)).toBe(true);
      const stopped = (await runCmdTool.run({ stopHandle: s.handle }, { projectRoot: root, runId, stateDir: cliState })) as unknown as BgResult;
      expect(stopped.stopped).toBe(true);
    } finally {
      db.close();
    }
  });
});
