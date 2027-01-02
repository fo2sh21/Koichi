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
  connectRpc,
  countStrings,
  createSession,
  effectIdsOf,
  hookPaths,
  hookPids,
  hookStepProvider,
  janitorScript,
  killChildDaemon,
  killPids,
  latestTurnRunId,
  notifyScript,
  outcomesForTool,
  prepareHookEnv,
  promptToEnd,
  readPids,
  setHookMode,
  startHarness,
  startHookDaemonChild,
  waitAllDead,
  waitHookMoment,
  type DaemonHarness,
  type HookPaths,
  type HookStep,
  type KillEnv,
} from "./hook-kill-fixtures.ts";

afterAll(cleanup);

const active: Array<{ env: KillEnv; hooks: HookPaths[] }> = [];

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

function expectOutcome(db: DaemonHarness["db"], runId: string, tool: string, kind: "ok" | "interrupted"): void {
  const outcome = outcomesForTool(db, runId, tool);
  expect(outcome.results.length + outcome.unconfirmed.length).toBe(1);
  if (kind === "ok") {
    expect(outcome.results).toHaveLength(1);
    expect(outcome.unconfirmed).toHaveLength(0);
    expect(JSON.parse(outcome.results[0]!.payload).ok).toBe(true);
  } else {
    expect(outcome.unconfirmed.length === 1 || JSON.parse(outcome.results[0]!.payload).ok === false).toBe(true);
  }
}

function casePids(env: KillEnv, paths: HookPaths): number[] {
  return [...readPids(env.paths.pidFile), ...readPids(env.paths.childPidFile), ...hookPids(paths)];
}

async function closeHarness(h: DaemonHarness): Promise<void> {
  h.rpc.close();
  await h.daemon.close().catch(() => undefined);
  h.db.close();
}

function openHarness(env: KillEnv, plans: HookStep[][]): Promise<DaemonHarness> {
  return startHarness(env, hookStepProvider(plans, "demo", "act"));
}

async function afterHardKill(
  daemon: Awaited<ReturnType<typeof startHookDaemonChild>>,
  oldPids: number[],
  stderrText: () => string,
): Promise<void> {
  await daemon.exited;
  expect(await waitAllDead([daemon.pid], 4_000)).toEqual([]);
  const survivors = await waitAllDead(oldPids, 4_000);
  if (survivors.length > 0) {
    process.stdout.write(
      `SURVIVORS after daemon hard kill (${process.platform}): ${JSON.stringify({ oldPids, survivors, stderr: stderrText() })}\n`,
    );
  }
  if (process.platform === "win32") expect(survivors).toEqual([]);
  killPids(survivors);
  await waitAllDead(survivors, 2_000);
}

describe("torture: daemon closed while each hook runs", () => {
  test("bodyguard running at daemon.close leaves no process, one record, next call works", async () => {
    const env = prepareHookEnv("hook-close-bg");
    const paths = hookPaths(env, "guard");
    track(env, paths);
    setHookMode(paths, "hang");
    addHooks(env, [{ name: "guard", job: "bodyguard", body: bodyguardScript(paths), tools: ["demo__act"] }]);
    let h: DaemonHarness | undefined;
    let restarted: DaemonHarness | undefined;
    let oldRun = "";
    let sid = "";
    try {
      h = await openHarness(env, [["search", { callId: "bg-close" }]]);
      sid = await createSession(h.rpc, env.s.root);
      await h.rpc.request("prompt", { sessionId: sid, text: "blocked" });
      await waitHookMoment(paths);
      const oldPids = casePids(env, paths);
      expect(callIdsOf(env.paths.log)).toEqual([]);
      expect(effectIdsOf(env.paths.effect)).toEqual([]);
      h.rpc.close();
      await h.daemon.close();
      oldRun = latestTurnRunId(h.db, sid);
      const events = readRun(h.db, oldRun);
      expect(events.length).toBeGreaterThan(0);
      expectOutcome(h.db, oldRun, "demo__act", "interrupted");
      h.db.close();
      h = undefined;
      expect(await waitAllDead(oldPids, 4_500)).toEqual([]);

      setHookMode(paths, "normal");
      restarted = await openHarness(env, [["search", { callId: "next" }]]);
      await restarted.rpc.request("sessions.subscribe", { sessionId: sid });
      await promptToEnd(restarted.rpc, sid, "next", oldRun);
      const nextRun = latestTurnRunId(restarted.db, sid);
      expect(nextRun).not.toBe(oldRun);
      expectOutcome(restarted.db, nextRun, "demo__act", "ok");
      expect(countStrings(callIdsOf(env.paths.log)).get("bg-close")).toBeUndefined();
      expect(countStrings(effectIdsOf(env.paths.effect)).get("bg-close")).toBeUndefined();
      expect(countStrings(callIdsOf(env.paths.log)).get("next")).toBe(1);
      expect(countStrings(effectIdsOf(env.paths.effect)).get("next")).toBe(1);
      expectSingleLogEffect(env);
    } finally {
      if (h) await closeHarness(h).catch(() => undefined);
      if (restarted) await closeHarness(restarted).catch(() => undefined);
    }
    const pids = casePids(env, paths);
    expect(pids.length).toBeGreaterThan(0);
    expect(await waitAllDead(pids, 4_500)).toEqual([]);
  }, 15_000);

  test("janitor running at daemon.close records the change, one record, next call works", async () => {
    const env = prepareHookEnv("hook-close-jan");
    const paths = hookPaths(env, "fmt");
    track(env, paths);
    setHookMode(paths, "halfway");
    addHooks(env, [{ name: "fmt", job: "janitor", body: janitorScript(paths), on: ["edit"] }]);
    let h: DaemonHarness | undefined;
    let restarted: DaemonHarness | undefined;
    let oldRun = "";
    let sid = "";
    try {
      h = await openHarness(env, [[{ write: { path: "a.txt", content: "hello\n" } }]]);
      sid = await createSession(h.rpc, env.s.root);
      await h.rpc.request("prompt", { sessionId: sid, text: "write" });
      await waitHookMoment(paths);
      expect(readFileSync(join(env.s.root, "a.txt"), "utf8")).toBe("cha");
      const oldPids = casePids(env, paths);
      h.rpc.close();
      await h.daemon.close();
      oldRun = latestTurnRunId(h.db, sid);
      const events = readRun(h.db, oldRun);
      expectOutcome(h.db, oldRun, "write_file", "ok");
      const changed = events.filter((e) => e.kind === "hook.changed");
      expect(changed).toHaveLength(1);
      const parsed = parseHookChangedEvent(changed[0]!, { stateDir: env.s.stateDir });
      expect(parsed?.files.some((f) => f.path === "a.txt")).toBe(true);
      h.db.close();
      h = undefined;
      expect(await waitAllDead(oldPids, 4_500)).toEqual([]);

      setHookMode(paths, "normal");
      restarted = await openHarness(env, [["search", { callId: "next" }]]);
      await restarted.rpc.request("sessions.subscribe", { sessionId: sid });
      await promptToEnd(restarted.rpc, sid, "next", oldRun);
      expectOutcome(restarted.db, latestTurnRunId(restarted.db, sid), "demo__act", "ok");
      expect(readFileSync(join(env.s.root, "a.txt"), "utf8")).toBe("cha");
      expect(countStrings(callIdsOf(env.paths.log)).get("next")).toBe(1);
      expect(countStrings(effectIdsOf(env.paths.effect)).get("next")).toBe(1);
      expectSingleLogEffect(env);
    } finally {
      if (h) await closeHarness(h).catch(() => undefined);
      if (restarted) await closeHarness(restarted).catch(() => undefined);
    }
    const pids = casePids(env, paths);
    expect(pids.length).toBeGreaterThan(0);
    expect(await waitAllDead(pids, 4_500)).toEqual([]);
  }, 15_000);

  test("notify running at daemon.close leaves no process, one record, next call works", async () => {
    const env = prepareHookEnv("hook-close-note");
    const paths = hookPaths(env, "note");
    track(env, paths);
    setHookMode(paths, "hang");
    addHooks(env, [{ name: "note", job: "notify", body: notifyScript(paths), on: ["settled"] }]);
    let h: DaemonHarness | undefined;
    let restarted: DaemonHarness | undefined;
    let oldRun = "";
    let sid = "";
    try {
      h = await openHarness(env, [["search", { callId: "notify-close" }]]);
      sid = await createSession(h.rpc, env.s.root);
      await promptToEnd(h.rpc, sid, "first");
      await waitHookMoment(paths);
      oldRun = latestTurnRunId(h.db, sid);
      expectOutcome(h.db, oldRun, "demo__act", "ok");
      const oldPids = casePids(env, paths);
      h.rpc.close();
      await h.daemon.close();
      h.db.close();
      h = undefined;
      expect(await waitAllDead(oldPids, 4_500)).toEqual([]);

      setHookMode(paths, "normal");
      restarted = await openHarness(env, [["search", { callId: "next" }]]);
      await restarted.rpc.request("sessions.subscribe", { sessionId: sid });
      await promptToEnd(restarted.rpc, sid, "next", oldRun);
      expectOutcome(restarted.db, latestTurnRunId(restarted.db, sid), "demo__act", "ok");
      expect(countStrings(callIdsOf(env.paths.log)).get("notify-close")).toBe(1);
      expect(countStrings(effectIdsOf(env.paths.effect)).get("notify-close")).toBe(1);
      expect(countStrings(callIdsOf(env.paths.log)).get("next")).toBe(1);
      expect(countStrings(effectIdsOf(env.paths.effect)).get("next")).toBe(1);
      expectSingleLogEffect(env);
    } finally {
      if (h) await closeHarness(h).catch(() => undefined);
      if (restarted) await closeHarness(restarted).catch(() => undefined);
    }
    const pids = casePids(env, paths);
    expect(pids.length).toBeGreaterThan(0);
    expect(await waitAllDead(pids, 4_500)).toEqual([]);
  }, 15_000);
});

describe("torture: daemon killed hard while each hook runs", () => {
  test("bodyguard running at daemon hard kill: call never approved or sent, next call works", async () => {
    const env = prepareHookEnv("hook-hard-bg");
    const paths = hookPaths(env, "guard");
    track(env, paths);
    setHookMode(paths, "hang");
    addHooks(env, [{ name: "guard", job: "bodyguard", body: bodyguardScript(paths), tools: ["demo__act"] }]);
    let daemon: Awaited<ReturnType<typeof startHookDaemonChild>> | undefined;
    let restarted: DaemonHarness | undefined;
    let rpc: Awaited<ReturnType<typeof connectRpc>> | undefined;
    try {
      daemon = await startHookDaemonChild(env, ["search", { callId: "bg-hard" }], "hard-bg");
      rpc = await connectRpc(daemon.endpoint);
      const sid = await createSession(rpc, env.s.root);
      await rpc.request("prompt", { sessionId: sid, text: "hard" });
      await waitHookMoment(paths);
      const oldPids = casePids(env, paths);
      rpc.close();
      killChildDaemon(daemon);
      await afterHardKill(daemon, oldPids, daemon.stderrText);

      setHookMode(paths, "normal");
      restarted = await openHarness(env, [["search", { callId: "next" }]]);
      const oldRun = latestTurnRunId(restarted.db, sid);
      const row = restarted.db.query("SELECT status FROM runs WHERE id = ?").get(oldRun) as { status: string } | null;
      expect(row?.status).toBe("interrupted");
      const approved = readRun(restarted.db, oldRun).filter((e) => e.kind === "tool.approved");
      expect(approved.some((e) => JSON.parse(e.payload).tool === "demo__act")).toBe(false);
      await restarted.rpc.request("sessions.subscribe", { sessionId: sid });
      await promptToEnd(restarted.rpc, sid, "next", oldRun);
      expectOutcome(restarted.db, latestTurnRunId(restarted.db, sid), "demo__act", "ok");
      expect(callIdsOf(env.paths.log)).toEqual(["next"]);
      expect(effectIdsOf(env.paths.effect)).toEqual(["next"]);
    } finally {
      rpc?.close();
      if (daemon) killChildDaemon(daemon);
      if (restarted) await closeHarness(restarted).catch(() => undefined);
    }
    expect(await waitAllDead(casePids(env, paths), 4_500)).toEqual([]);
  }, 15_000);

  test("janitor running at daemon hard kill: hook gone on win32, one record, next call works", async () => {
    const env = prepareHookEnv("hook-hard-jan");
    const paths = hookPaths(env, "fmt");
    track(env, paths);
    setHookMode(paths, "halfway");
    addHooks(env, [{ name: "fmt", job: "janitor", body: janitorScript(paths), on: ["edit"] }]);
    let daemon: Awaited<ReturnType<typeof startHookDaemonChild>> | undefined;
    let restarted: DaemonHarness | undefined;
    let rpc: Awaited<ReturnType<typeof connectRpc>> | undefined;
    try {
      daemon = await startHookDaemonChild(env, [{ write: { path: "a.txt", content: "hello\n" } }], "hard-jan");
      rpc = await connectRpc(daemon.endpoint);
      const sid = await createSession(rpc, env.s.root);
      await rpc.request("prompt", { sessionId: sid, text: "hard" });
      await waitHookMoment(paths);
      expect(readFileSync(join(env.s.root, "a.txt"), "utf8")).toBe("cha");
      const oldPids = casePids(env, paths);
      expect(oldPids.some((pid) => pid > 0)).toBe(true);
      rpc.close();
      killChildDaemon(daemon);
      await afterHardKill(daemon, oldPids, daemon.stderrText);

      setHookMode(paths, "normal");
      restarted = await openHarness(env, [["search", { callId: "next" }]]);
      const oldRun = latestTurnRunId(restarted.db, sid);
      const events = readRun(restarted.db, oldRun);
      expect(events.length).toBeGreaterThan(0);
      expectOutcome(restarted.db, oldRun, "write_file", "ok");
      await restarted.rpc.request("sessions.subscribe", { sessionId: sid });
      await promptToEnd(restarted.rpc, sid, "next", oldRun);
      expectOutcome(restarted.db, latestTurnRunId(restarted.db, sid), "demo__act", "ok");
      expect(readFileSync(join(env.s.root, "a.txt"), "utf8")).toBe("cha");
      expect(countStrings(callIdsOf(env.paths.log)).get("next")).toBe(1);
      expect(countStrings(effectIdsOf(env.paths.effect)).get("next")).toBe(1);
      expectSingleLogEffect(env);
    } finally {
      rpc?.close();
      if (daemon) killChildDaemon(daemon);
      if (restarted) await closeHarness(restarted).catch(() => undefined);
    }
    expect(await waitAllDead(casePids(env, paths), 4_500)).toEqual([]);
  }, 15_000);

  test("notify running at daemon hard kill: hook gone on win32, one record, next call works", async () => {
    const env = prepareHookEnv("hook-hard-note");
    const paths = hookPaths(env, "note");
    track(env, paths);
    setHookMode(paths, "hang");
    addHooks(env, [{ name: "note", job: "notify", body: notifyScript(paths), on: ["settled"] }]);
    let daemon: Awaited<ReturnType<typeof startHookDaemonChild>> | undefined;
    let restarted: DaemonHarness | undefined;
    let rpc: Awaited<ReturnType<typeof connectRpc>> | undefined;
    try {
      daemon = await startHookDaemonChild(env, ["search", { callId: "notify-hard" }], "hard-note");
      rpc = await connectRpc(daemon.endpoint);
      const sid = await createSession(rpc, env.s.root);
      const ended = rpc.nextTurnEnd(sid);
      await rpc.request("prompt", { sessionId: sid, text: "first" });
      await ended;
      await waitHookMoment(paths);
      const oldPids = casePids(env, paths);
      expect(oldPids.some((pid) => pid > 0)).toBe(true);
      rpc.close();
      killChildDaemon(daemon);
      await afterHardKill(daemon, oldPids, daemon.stderrText);

      setHookMode(paths, "normal");
      restarted = await openHarness(env, [["search", { callId: "next" }]]);
      const oldRun = latestTurnRunId(restarted.db, sid);
      expectOutcome(restarted.db, oldRun, "demo__act", "ok");
      await restarted.rpc.request("sessions.subscribe", { sessionId: sid });
      await promptToEnd(restarted.rpc, sid, "next", oldRun);
      expectOutcome(restarted.db, latestTurnRunId(restarted.db, sid), "demo__act", "ok");
      expect(countStrings(callIdsOf(env.paths.log)).get("notify-hard")).toBe(1);
      expect(countStrings(effectIdsOf(env.paths.effect)).get("notify-hard")).toBe(1);
      expect(countStrings(callIdsOf(env.paths.log)).get("next")).toBe(1);
      expect(countStrings(effectIdsOf(env.paths.effect)).get("next")).toBe(1);
      expectSingleLogEffect(env);
    } finally {
      rpc?.close();
      if (daemon) killChildDaemon(daemon);
      if (restarted) await closeHarness(restarted).catch(() => undefined);
    }
    expect(await waitAllDead(casePids(env, paths), 4_500)).toEqual([]);
  }, 15_000);
});
