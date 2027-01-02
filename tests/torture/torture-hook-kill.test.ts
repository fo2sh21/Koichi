import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readRun } from "../../src/core/event-log.ts";
import { parseHookChangedEvent } from "../../src/core/store/hook-changes.ts";
import {
  addHooks,
  bodyguardScript,
  callIdsOf,
  cleanup,
  countStrings,
  createSession,
  effectIdsOf,
  hookPaths,
  hookPids,
  hookStepProvider,
  janitorScript,
  killPids,
  latestTurnRunId,
  notifyScript,
  outcomesForTool,
  prepareHookEnv,
  promptToEnd,
  readPids,
  setHookMode,
  startHarness,
  waitAllDead,
  waitHookMoment,
  yieldEvents,
  type DaemonHarness,
  type HookPaths,
  type HookStep,
  type KillEnv,
} from "./hook-kill-fixtures.ts";

afterAll(cleanup);

interface ActiveCase {
  env: KillEnv;
  hooks: HookPaths[];
}

const active: ActiveCase[] = [];

afterEach(() => {
  for (const entry of active.splice(0)) {
    const pids = [
      ...readPids(entry.env.paths.pidFile),
      ...readPids(entry.env.paths.childPidFile),
      ...entry.hooks.flatMap(hookPids),
    ];
    killPids(pids);
    entry.env.restore();
  }
});

function track(env: KillEnv, ...hooks: HookPaths[]): void {
  active.push({ env, hooks });
}

function expectSingleLogEffect(env: KillEnv): void {
  const log = countStrings(callIdsOf(env.paths.log));
  const effects = countStrings(effectIdsOf(env.paths.effect));
  expect([...log.values()].every((n) => n === 1)).toBe(true);
  expect([...effects.values()].every((n) => n === 1)).toBe(true);
  expect([...log.keys()].sort()).toEqual([...effects.keys()].sort());
}

function countToolEvents(db: DaemonHarness["db"], runId: string, kind: string, tool: string): number {
  return readRun(db, runId).filter((e) => {
    if (e.kind !== kind) return false;
    try {
      return JSON.parse(e.payload).tool === tool;
    } catch {
      return false;
    }
  }).length;
}

function deniedFor(db: DaemonHarness["db"], runId: string, tool: string): number {
  return countToolEvents(db, runId, "tool.denied", tool);
}

function expectOutcome(
  db: DaemonHarness["db"],
  runId: string,
  tool: string,
  kind: "ok" | "unconfirmed" | "denied" | "interrupted",
): void {
  const outcome = outcomesForTool(db, runId, tool);
  if (kind === "ok") {
    expect(outcome.results).toHaveLength(1);
    expect(outcome.unconfirmed).toHaveLength(0);
    expect(JSON.parse(outcome.results[0]!.payload).ok).toBe(true);
  } else if (kind === "unconfirmed") {
    expect(outcome.results).toHaveLength(0);
    expect(outcome.unconfirmed).toHaveLength(1);
  } else if (kind === "denied") {
    expect(outcome.results).toHaveLength(0);
    expect(outcome.unconfirmed).toHaveLength(0);
    expect(deniedFor(db, runId, tool)).toBe(1);
  } else {
    expect(outcome.results).toHaveLength(1);
    expect(outcome.unconfirmed).toHaveLength(0);
    expect(JSON.parse(outcome.results[0]!.payload).ok).toBe(false);
  }
}

async function allCasePidsDead(env: KillEnv, hooks: HookPaths[]): Promise<void> {
  const pids = [
    ...readPids(env.paths.pidFile),
    ...readPids(env.paths.childPidFile),
    ...hooks.flatMap(hookPids),
  ];
  expect(pids.length).toBeGreaterThan(0);
  expect(await waitAllDead(pids, 4_500)).toEqual([]);
}

async function withHarness(env: KillEnv, plans: Parameters<typeof hookStepProvider>[0], run: (h: DaemonHarness) => Promise<void>): Promise<void> {
  let harness: DaemonHarness | undefined;
  try {
    harness = await startHarness(env, hookStepProvider(plans, "demo", "act"));
    await run(harness);
  } finally {
    if (harness) {
      harness.rpc.close();
      await harness.daemon.close().catch(() => undefined);
      harness.db.close();
    }
  }
}

describe("torture: hook processes killed mid-call", () => {
  test("bodyguard killed during its check refuses the call and no effect happens", async () => {
    const env = prepareHookEnv("hook-bg-check");
    const paths = hookPaths(env, "guard");
    track(env, paths);
    setHookMode(paths, "hang");
    addHooks(env, [{ name: "guard", job: "bodyguard", body: bodyguardScript(paths), tools: ["demo__act"] }]);
    const plans: HookStep[][] = [["search", { callId: "bg-check" }], ["search", { callId: "next" }]];
    await withHarness(env, plans, async (harness) => {
      const sid = await createSession(harness.rpc, env.s.root);
      const ended = harness.rpc.nextTurnEnd(sid);
      await harness.rpc.request("prompt", { sessionId: sid, text: "blocked" });
      const pid = await waitHookMoment(paths);
      killPids([pid]);
      await ended;

      const runId = latestTurnRunId(harness.db, sid);
      expectOutcome(harness.db, runId, "demo__act", "denied");
      expect(countToolEvents(harness.db, runId, "tool.approved", "demo__act")).toBe(0);
      expect(callIdsOf(env.paths.log)).toEqual([]);
      expect(effectIdsOf(env.paths.effect)).toEqual([]);
      const warns = readRun(harness.db, runId).filter((e) => {
        if (e.kind !== "loop.warn") return false;
        const payload = JSON.parse(e.payload) as Record<string, unknown>;
        return payload.kind === "hook_guard" && payload.hook === "guard";
      });
      expect(warns).toHaveLength(1);
      expect(deniedFor(harness.db, runId, "demo__act")).toBe(1);

      setHookMode(paths, "normal");
      await promptToEnd(harness.rpc, sid, "next");
      expectOutcome(harness.db, latestTurnRunId(harness.db, sid), "demo__act", "ok");
      expect(countStrings(callIdsOf(env.paths.log)).get("next")).toBe(1);
      expect(countStrings(effectIdsOf(env.paths.effect)).get("next")).toBe(1);
      expectSingleLogEffect(env);
    });
    await allCasePidsDead(env, [paths]);
  }, 15_000);

  test("janitor killed halfway through a change warns, records the change, and the run goes on", async () => {
    const env = prepareHookEnv("hook-janitor-half");
    const paths = hookPaths(env, "fmt");
    track(env, paths);
    setHookMode(paths, "halfway");
    addHooks(env, [{ name: "fmt", job: "janitor", body: janitorScript(paths), on: ["edit"] }]);
    const plans: HookStep[][] = [[{ write: { path: "a.txt", content: "hello\n" } }], ["search", { callId: "next" }]];
    await withHarness(env, plans, async (harness) => {
      const sid = await createSession(harness.rpc, env.s.root);
      const ended = harness.rpc.nextTurnEnd(sid);
      await harness.rpc.request("prompt", { sessionId: sid, text: "write" });
      const pid = await waitHookMoment(paths);
      expect(readFileSync(join(env.s.root, "a.txt"), "utf8")).toBe("cha");
      killPids([pid]);
      await ended;

      const runId = latestTurnRunId(harness.db, sid);
      const events = readRun(harness.db, runId);
      expect(events.some((e) => e.kind === "run.completed" || (e.kind === "run.status" && JSON.parse(e.payload).status === "succeeded"))).toBe(true);
      expect(readFileSync(join(env.s.root, "a.txt"), "utf8")).toBe("cha");
      expectOutcome(harness.db, runId, "write_file", "ok");
      const changed = events.filter((e) => e.kind === "hook.changed");
      expect(changed).toHaveLength(1);
      const parsed = parseHookChangedEvent(changed[0]!, { stateDir: env.s.stateDir });
      expect(parsed?.hook).toBe("fmt");
      expect(parsed?.files.some((f) => f.path === "a.txt")).toBe(true);
      const warns = events.filter((e) => {
        if (e.kind !== "loop.warn") return false;
        const payload = JSON.parse(e.payload) as Record<string, unknown>;
        return payload.kind === "hook_janitor" && payload.hook === "fmt";
      });
      expect(warns.length).toBeGreaterThanOrEqual(1);

      setHookMode(paths, "normal");
      await promptToEnd(harness.rpc, sid, "next");
      expectOutcome(harness.db, latestTurnRunId(harness.db, sid), "demo__act", "ok");
      expect(countStrings(callIdsOf(env.paths.log)).get("next")).toBe(1);
      expect(countStrings(effectIdsOf(env.paths.effect)).get("next")).toBe(1);
      expectSingleLogEffect(env);
    });
    await allCasePidsDead(env, [paths]);
  }, 15_000);

  test("notify hook killed leaves at most a warning and the next call works", async () => {
    const env = prepareHookEnv("hook-notify-kill");
    const paths = hookPaths(env, "note");
    track(env, paths);
    setHookMode(paths, "hang");
    addHooks(env, [{ name: "note", job: "notify", body: notifyScript(paths), on: ["settled"] }]);
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(" "));
    };
    try {
      const plans: HookStep[][] = [["search", { callId: "notify-call" }], ["search", { callId: "next" }]];
      await withHarness(env, plans, async (harness) => {
        const sid = await createSession(harness.rpc, env.s.root);
        await promptToEnd(harness.rpc, sid, "first");
        const pid = await waitHookMoment(paths);
        killPids([pid]);
        expect(await waitAllDead([...hookPids(paths)], 4_500)).toEqual([]);
        await yieldEvents();

        const runId = latestTurnRunId(harness.db, sid);
        expectOutcome(harness.db, runId, "demo__act", "ok");
        expect(countStrings(callIdsOf(env.paths.log)).get("notify-call")).toBe(1);
        expect(countStrings(effectIdsOf(env.paths.effect)).get("notify-call")).toBe(1);
        expect(warnings.filter((w) => w.includes("notify hook note")).length).toBeLessThanOrEqual(1);

        setHookMode(paths, "normal");
        await promptToEnd(harness.rpc, sid, "next");
        expectOutcome(harness.db, latestTurnRunId(harness.db, sid), "demo__act", "ok");
        expect(countStrings(callIdsOf(env.paths.log)).get("next")).toBe(1);
        expect(countStrings(effectIdsOf(env.paths.effect)).get("next")).toBe(1);
        expectSingleLogEffect(env);
      });
    } finally {
      console.warn = origWarn;
    }
    await allCasePidsDead(env, [paths]);
  }, 15_000);
});
