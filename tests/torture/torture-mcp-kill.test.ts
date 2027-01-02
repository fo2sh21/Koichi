import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  approveConfigured,
  callIdsOf,
  configureLocal,
  countStrings,
  createSession,
  effectIdsOf,
  isAlive,
  killPids,
  latestTurnRunId,
  outcomesForTool,
  planProvider,
  promptToEnd,
  readPids,
  setMode,
  setupKillEnv,
  startHarness,
  waitAllDead,
  waitForLines,
  yieldEvents,
  type DaemonHarness,
  type FakeStep,
  type KillEnv,
} from "./mcp-kill-fixtures.ts";
import { cleanup, scratch } from "./fixtures.ts";

afterAll(cleanup);

const active: KillEnv[] = [];

afterEach(() => {
  for (const env of active.splice(0)) {
    killPids([...readPids(env.paths.pidFile), ...readPids(env.paths.childPidFile)]);
    env.restore();
  }
});

function casePids(env: KillEnv): number[] {
  return [...readPids(env.paths.pidFile), ...readPids(env.paths.childPidFile)];
}

function allAtMostOnce(values: readonly string[]): boolean {
  return [...countStrings(values).values()].every((count) => count === 1);
}

interface Moment {
  id: string;
  title: string;
  mode: string;
  marker: string;
  callId?: string;
}

const MOMENTS: Moment[] = [
  { id: "start", title: "while starting", mode: "start", marker: "start" },
  { id: "list", title: "while listing tools", mode: "list", marker: "list" },
  { id: "arrived", title: "just after the request arrived", mode: "after-request", marker: "after-request", callId: "kill-arrived" },
  { id: "partial", title: "in the middle of writing its answer", mode: "write-partial", marker: "write-partial", callId: "kill-partial" },
  { id: "answer", title: "just after the full answer", mode: "after-answer", marker: "after-answer", callId: "kill-answer" },
  { id: "child", title: "while a child of its own is running", mode: "child", marker: "child", callId: "kill-child" },
];

describe("torture: local MCP server killed at the moment it reaches", () => {
  for (const moment of MOMENTS) {
    test(moment.title, async () => {
      const env = setupKillEnv(scratch(`mcp-kill-${moment.id}`), "demo");
      active.push(env);
      configureLocal(env, "demo");
      setMode(env.paths, moment.mode);

      const firstPlan: FakeStep[] = moment.callId ? ["search", { callId: moment.callId }] : ["search"];
      const nextPlan: FakeStep[] = ["search", { callId: "next" }];
      const plans: FakeStep[][] = [firstPlan, nextPlan];
      let harness: DaemonHarness | undefined;
      try {
        harness = await startHarness(env, planProvider("demo", "act", plans));
        const sid = await createSession(harness.rpc, env.s.root);
        const ended = harness.rpc.nextTurnEnd(sid);
        await harness.rpc.request("prompt", { sessionId: sid, text: moment.title });

        const markerLines = await waitForLines(env.paths.marker, 1);
        expect(markerLines[0]!.startsWith(`${moment.marker} `)).toBe(true);
        await waitForLines(env.paths.pidFile, 1);
        if (moment.id === "child") await waitForLines(env.paths.childPidFile, 1);
        const atMoment = casePids(env);
        expect(atMoment.length).toBeGreaterThan(0);
        expect(atMoment.some((pid) => isAlive(pid))).toBe(true);
        killPids(readPids(env.paths.pidFile));
        await ended;

        const runId = latestTurnRunId(harness.db, sid);
        if (moment.callId) {
          const outcome = outcomesForTool(harness.db, runId, "demo__act");
          expect(outcome.results.length + outcome.unconfirmed.length).toBe(1);
          const logCounts = countStrings(callIdsOf(env.paths.log));
          expect(logCounts.get(moment.callId)).toBe(1);
          expect([...logCounts.values()].every((n) => n === 1)).toBe(true);
          const effectCounts = countStrings(effectIdsOf(env.paths.effect));
          expect(effectCounts.get(moment.callId)).toBe(1);
          expect([...effectCounts.values()].every((n) => n === 1)).toBe(true);
          if (outcome.results.length === 1) {
            expect(JSON.parse(outcome.results[0]!.payload).ok).toBe(true);
          } else {
            expect(JSON.parse(outcome.unconfirmed[0]!.payload).reason).toBe("mcp_connection_lost");
          }
        } else {
          const outcome = outcomesForTool(harness.db, runId, "mcp_search");
          expect(outcome.results.length).toBe(1);
          expect(outcome.unconfirmed.length).toBe(0);
          expect(callIdsOf(env.paths.log)).toEqual([]);
          expect(effectIdsOf(env.paths.effect)).toEqual([]);
        }

        expect(casePids(env).length).toBeGreaterThan(0);
        expect(await waitAllDead(casePids(env), 4_500)).toEqual([]);
        await yieldEvents();
        setMode(env.paths, "normal");
        await promptToEnd(harness.rpc, sid, "next");

        const nextRun = latestTurnRunId(harness.db, sid);
        const nextOutcome = outcomesForTool(harness.db, nextRun, "demo__act");
        expect(nextOutcome.results.length).toBe(1);
        expect(nextOutcome.unconfirmed.length).toBe(0);
        expect(JSON.parse(nextOutcome.results[0]!.payload).ok).toBe(true);
        const logCounts = countStrings(callIdsOf(env.paths.log));
        expect(logCounts.get("next")).toBe(1);
        expect([...logCounts.values()].every((n) => n === 1)).toBe(true);
        const effectCounts = countStrings(effectIdsOf(env.paths.effect));
        expect(effectCounts.get("next")).toBe(1);
        expect([...effectCounts.values()].every((n) => n === 1)).toBe(true);
      } finally {
        if (harness) {
          harness.rpc.close();
          await harness.daemon.close().catch(() => undefined);
          harness.db.close();
        }
      }
      expect(await waitAllDead(casePids(env), 4_500)).toEqual([]);
    }, 15_000);
  }

  test("two sessions using the same server both end once when it dies", async () => {
    const env = setupKillEnv(scratch("mcp-kill-two-sessions"), "demo");
    active.push(env);
    configureLocal(env, "demo");
    const root2 = join(env.s.base, "proj-two");
    mkdirSync(root2, { recursive: true });
    approveConfigured(env, root2);
    setMode(env.paths, "hold");

    const plans: FakeStep[][] = [
      ["search", { callId: "s1" }],
      ["search", { callId: "s2" }],
      [{ callId: "s1-next" }],
      [{ callId: "s2-next" }],
    ];
    let harness: DaemonHarness | undefined;
    try {
      harness = await startHarness(env, planProvider("demo", "act", plans));
      const s1 = await createSession(harness.rpc, env.s.root);
      const s2 = await createSession(harness.rpc, root2);

      const ended1 = harness.rpc.nextTurnEnd(s1);
      await harness.rpc.request("prompt", { sessionId: s1, text: "one" });
      await waitForLines(env.paths.marker, 1);
      const firstMarker = (await waitForLines(env.paths.marker, 1))[0]!;
      expect(firstMarker).toContain(" s1");

      const ended2 = harness.rpc.nextTurnEnd(s2);
      await harness.rpc.request("prompt", { sessionId: s2, text: "two" });
      const markers = await waitForLines(env.paths.marker, 2);
      expect(markers.some((line) => line.includes(" s1"))).toBe(true);
      expect(markers.some((line) => line.includes(" s2"))).toBe(true);

      await waitForLines(env.paths.pidFile, 2);
      const serverPids = readPids(env.paths.pidFile);
      expect(serverPids.length).toBe(2);
      expect(serverPids.every((pid) => isAlive(pid))).toBe(true);
      killPids(serverPids);
      await Promise.all([ended1, ended2]);

      for (const sid of [s1, s2]) {
        const runId = latestTurnRunId(harness.db, sid);
        const outcome = outcomesForTool(harness.db, runId, "demo__act");
        expect(outcome.results.length).toBe(0);
        expect(outcome.unconfirmed.length).toBe(1);
        expect(JSON.parse(outcome.unconfirmed[0]!.payload).reason).toBe("mcp_connection_lost");
      }
      expect(allAtMostOnce(callIdsOf(env.paths.log))).toBe(true);
      expect(countStrings(callIdsOf(env.paths.log)).get("s1")).toBe(1);
      expect(countStrings(callIdsOf(env.paths.log)).get("s2")).toBe(1);
      expect(allAtMostOnce(effectIdsOf(env.paths.effect))).toBe(true);
      expect(await waitAllDead(casePids(env), 4_500)).toEqual([]);

      await yieldEvents();
      setMode(env.paths, "normal");
      await promptToEnd(harness.rpc, s1, "next one");
      await promptToEnd(harness.rpc, s2, "next two");

      for (const sid of [s1, s2]) {
        const runId = latestTurnRunId(harness.db, sid);
        const outcome = outcomesForTool(harness.db, runId, "demo__act");
        expect(outcome.results.length).toBe(1);
        expect(outcome.unconfirmed.length).toBe(0);
        expect(JSON.parse(outcome.results[0]!.payload).ok).toBe(true);
      }
      const logCounts = countStrings(callIdsOf(env.paths.log));
      const effectCounts = countStrings(effectIdsOf(env.paths.effect));
      for (const id of ["s1", "s2", "s1-next", "s2-next"]) {
        expect(logCounts.get(id)).toBe(1);
        expect(effectCounts.get(id)).toBe(1);
      }
      expect([...logCounts.values()].every((n) => n === 1)).toBe(true);
      expect([...effectCounts.values()].every((n) => n === 1)).toBe(true);
    } finally {
      if (harness) {
        harness.rpc.close();
        await harness.daemon.close().catch(() => undefined);
        harness.db.close();
      }
    }
    expect(await waitAllDead(casePids(env), 4_500)).toEqual([]);
  }, 15_000);
});
