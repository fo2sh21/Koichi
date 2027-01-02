import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLog, readRun } from "../../src/core/event-log.ts";
import { mcpOutsideItemsForState } from "../../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../../src/tools/catalog.ts";
import { startDaemon } from "../../src/daemon/server.ts";
import {
  DAEMON_CHILD,
  HTTP_SERVER,
  callIdsOf,
  configureHttp,
  configureLocal,
  connectRpc,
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
  waitForFile,
  waitForLines,
  yieldEvents,
  type DaemonHarness,
  type FakeStep,
  type KillEnv,
} from "./mcp-kill-fixtures.ts";
import { cleanup, scratch } from "./fixtures.ts";

afterAll(cleanup);

const active: KillEnv[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.pid) killPids([child.pid]);
  }
  for (const env of active.splice(0)) {
    killPids([...readPids(env.paths.pidFile), ...readPids(env.paths.childPidFile)]);
    env.restore();
  }
});

function allAtMostOnce(values: readonly string[]): boolean {
  return [...countStrings(values).values()].every((count) => count === 1);
}

function casePids(env: KillEnv): number[] {
  return [...readPids(env.paths.pidFile), ...readPids(env.paths.childPidFile)];
}

async function startHttpServer(env: KillEnv, label: string, port = 0): Promise<{ pid: number; port: number }> {
  const ready = join(env.s.base, `http-ready-${label}.txt`);
  const portFile = join(env.s.base, "http-port.txt");
  const child = spawn(
    process.execPath,
    [
      HTTP_SERVER,
      "--port", String(port),
      "--port-file", portFile,
      "--ready-file", ready,
      "--mode-file", env.paths.modeFile,
      "--marker-file", env.paths.marker,
      "--gate", env.paths.gateFile,
      "--log", env.paths.log,
      "--effect", env.paths.effect,
      "--pid-file", env.paths.pidFile,
    ],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
  );
  children.push(child);
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  try {
    await waitForFile(ready, 6_000);
  } catch {
    throw new Error(`HTTP fixture did not start: ${stderr.slice(-500)}`);
  }
  const pid = Number(readFileSync(ready, "utf8").trim());
  const actualPort = Number(readFileSync(portFile, "utf8").trim());
  expect(pid).toBeGreaterThan(0);
  expect(actualPort).toBeGreaterThan(0);
  return { pid, port: actualPort };
}

const CUTS = [
  { id: "cut", mode: "cut-before-answer", title: "connection cut before the answer" },
  { id: "stream", mode: "mid-stream", title: "connection cut in the middle of an event stream" },
];

describe("torture: HTTP MCP server on localhost", () => {
  for (const cut of CUTS) {
    test(cut.title, async () => {
      const env = setupKillEnv(scratch(`mcp-http-${cut.id}`), "web");
      active.push(env);
      setMode(env.paths, cut.mode);
      const server = await startHttpServer(env, "one");
      configureHttp(env, "web", `http://127.0.0.1:${server.port}/mcp`);
      const killId = `kill-${cut.id}`;
      const plans: FakeStep[][] = [
        ["search", { callId: killId }],
        ["search", { callId: "next" }],
      ];
      let harness: DaemonHarness | undefined;
      try {
        harness = await startHarness(env, planProvider("web", "act", plans));
        const sid = await createSession(harness.rpc, env.s.root);
        const ended = harness.rpc.nextTurnEnd(sid);
        await harness.rpc.request("prompt", { sessionId: sid, text: cut.title });

        const markers = await waitForLines(env.paths.marker, 1);
        expect(markers[0]!.startsWith(`${cut.mode} `)).toBe(true);
        writeFileSync(env.paths.gateFile, "go");
        await ended;

        const runId = latestTurnRunId(harness.db, sid);
        const outcome = outcomesForTool(harness.db, runId, "web__act");
        expect(outcome.results.length).toBe(0);
        expect(outcome.unconfirmed.length).toBe(1);
        expect(JSON.parse(outcome.unconfirmed[0]!.payload).reason).toBe("mcp_connection_lost");
        expect(countStrings(callIdsOf(env.paths.log)).get(killId)).toBe(1);
        expect(allAtMostOnce(callIdsOf(env.paths.log))).toBe(true);
        expect(countStrings(effectIdsOf(env.paths.effect)).get(killId)).toBe(1);
        expect(allAtMostOnce(effectIdsOf(env.paths.effect))).toBe(true);

        await yieldEvents();
        setMode(env.paths, "normal");
        await promptToEnd(harness.rpc, sid, "next");
        const nextOutcome = outcomesForTool(harness.db, latestTurnRunId(harness.db, sid), "web__act");
        expect(nextOutcome.results.length).toBe(1);
        expect(nextOutcome.unconfirmed.length).toBe(0);
        expect(JSON.parse(nextOutcome.results[0]!.payload).ok).toBe(true);
        const logCounts = countStrings(callIdsOf(env.paths.log));
        const effectCounts = countStrings(effectIdsOf(env.paths.effect));
        expect(logCounts.get("next")).toBe(1);
        expect(effectCounts.get("next")).toBe(1);
        expect([...logCounts.values()].every((n) => n === 1)).toBe(true);
        expect([...effectCounts.values()].every((n) => n === 1)).toBe(true);
      } finally {
        if (harness) {
          harness.rpc.close();
          await harness.daemon.close().catch(() => undefined);
          harness.db.close();
        }
        killPids(casePids(env));
      }
      expect(await waitAllDead(casePids(env), 4_500)).toEqual([]);
    }, 15_000);
  }

  test("server gone on the next call, then a restarted server handles the following call", async () => {
    const env = setupKillEnv(scratch("mcp-http-gone"), "web");
    active.push(env);
    setMode(env.paths, "normal");
    const server = await startHttpServer(env, "one");
    configureHttp(env, "web", `http://127.0.0.1:${server.port}/mcp`);
    const plans: FakeStep[][] = [
      ["search", { callId: "first" }],
      ["search", { callId: "gone" }],
      ["search", { callId: "after" }],
    ];
    let harness: DaemonHarness | undefined;
    try {
      harness = await startHarness(env, planProvider("web", "act", plans));
      const sid = await createSession(harness.rpc, env.s.root);
      await promptToEnd(harness.rpc, sid, "first");
      const first = outcomesForTool(harness.db, latestTurnRunId(harness.db, sid), "web__act");
      expect(first.results.length).toBe(1);
      expect(JSON.parse(first.results[0]!.payload).ok).toBe(true);
      expect(countStrings(callIdsOf(env.paths.log)).get("first")).toBe(1);
      expect(countStrings(effectIdsOf(env.paths.effect)).get("first")).toBe(1);
      expect(isAlive(server.pid)).toBe(true);

      killPids([server.pid]);
      expect(await waitAllDead([server.pid], 4_000)).toEqual([]);
      await promptToEnd(harness.rpc, sid, "gone");
      const gone = outcomesForTool(harness.db, latestTurnRunId(harness.db, sid), "web__act");
      expect(gone.results.length + gone.unconfirmed.length).toBe(1);
      if (gone.results.length === 1) {
        expect(JSON.parse(gone.results[0]!.payload).ok).toBe(false);
      } else {
        expect(JSON.parse(gone.unconfirmed[0]!.payload).reason).toBe("mcp_connection_lost");
      }
      expect(callIdsOf(env.paths.log).includes("gone")).toBe(false);
      expect(effectIdsOf(env.paths.effect).includes("gone")).toBe(false);

      const restarted = await startHttpServer(env, "two", server.port);
      expect(restarted.pid).not.toBe(server.pid);
      await yieldEvents();
      await promptToEnd(harness.rpc, sid, "after");
      const after = outcomesForTool(harness.db, latestTurnRunId(harness.db, sid), "web__act");
      expect(after.results.length).toBe(1);
      expect(after.unconfirmed.length).toBe(0);
      expect(JSON.parse(after.results[0]!.payload).ok).toBe(true);
      const logCounts = countStrings(callIdsOf(env.paths.log));
      const effectCounts = countStrings(effectIdsOf(env.paths.effect));
      expect(logCounts.get("first")).toBe(1);
      expect(logCounts.get("after")).toBe(1);
      expect(effectCounts.get("first")).toBe(1);
      expect(effectCounts.get("after")).toBe(1);
      expect(allAtMostOnce(callIdsOf(env.paths.log))).toBe(true);
      expect(allAtMostOnce(effectIdsOf(env.paths.effect))).toBe(true);
    } finally {
      if (harness) {
        harness.rpc.close();
        await harness.daemon.close().catch(() => undefined);
        harness.db.close();
      }
      killPids(casePids(env));
    }
    expect(await waitAllDead(casePids(env), 4_500)).toEqual([]);
  }, 15_000);
});

describe("torture: daemon killed hard during a call", () => {
  test("restart stops the run cleanly, marks the call unconfirmed, and never resends it", async () => {
    const env = setupKillEnv(scratch("mcp-daemon-hard"), "demo");
    active.push(env);
    configureLocal(env, "demo");
    setMode(env.paths, "child");
    const ready = join(env.s.base, "daemon-ready.json");
    const child = spawn(
      process.execPath,
      [
        DAEMON_CHILD,
        JSON.stringify({
          stateDir: env.s.stateDir,
          dbPath: env.s.dbPath,
          readyFile: ready,
          server: "demo",
          tool: "act",
          steps: ["search", { callId: "kill-daemon" }] satisfies FakeStep[],
        }),
      ],
      { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
    );
    children.push(child);
    let childErr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      childErr += chunk.toString("utf8");
    });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    let harness: DaemonHarness | undefined;
    try {
      let readyText: string;
      try {
        readyText = await waitForFile(ready, 8_000);
      } catch {
        throw new Error(`daemon child did not start: ${childErr.slice(-800)}`);
      }
      const first = JSON.parse(readyText) as { endpoint: string; pid: number };
      expect(first.pid).toBeGreaterThan(0);
      const rpc = await connectRpc(first.endpoint);
      try {
        const sid = await createSession(rpc, env.s.root);
        await rpc.request("prompt", { sessionId: sid, text: "kill daemon mid call" });
        const markers = await waitForLines(env.paths.marker, 1);
        expect(markers[0]).toContain("kill-daemon");
        await waitForLines(env.paths.pidFile, 1);
        await waitForLines(env.paths.childPidFile, 1);
        const oldServerPids = [...readPids(env.paths.pidFile), ...readPids(env.paths.childPidFile)];
        expect(oldServerPids.length).toBeGreaterThan(1);
        expect(oldServerPids.every((pid) => isAlive(pid))).toBe(true);
        rpc.close();

        killPids([first.pid]);
        await exited;
        expect(await waitAllDead([first.pid], 4_000)).toEqual([]);
        const survivors = await waitAllDead(oldServerPids, 4_000);
        if (survivors.length > 0) {
          process.stdout.write(
            `SURVIVORS after daemon hard kill (${process.platform}): ${JSON.stringify({ oldServerPids, survivors, childErr })}\n`,
          );
        }
        if (process.platform === "win32") expect(survivors).toEqual([]);
        killPids(survivors);
        await waitAllDead(survivors, 2_000);

        setMode(env.paths, "normal");
        const db = openLog(env.s.dbPath);
        const daemon = await startDaemon({
          catalog: defaultCatalog(),
          stateDir: env.s.stateDir,
          db,
          requireAuth: false,
          pollMs: 10,
          outsideItems: (p) => mcpOutsideItemsForState(env.s.stateDir, p),
          providerFactory: planProvider("demo", "act", [["search", { callId: "next-after-restart" }]]),
        });
        const rpc2 = await connectRpc(daemon.endpoint);
        harness = { db, daemon, rpc: rpc2 };
        const oldRunId = latestTurnRunId(db, sid);
        const oldEvents = readRun(db, oldRunId);
        expect(oldEvents.length).toBeGreaterThan(0);
        const oldOutcome = outcomesForTool(db, oldRunId, "demo__act");
        expect(oldOutcome.results.length).toBe(0);
        expect(oldOutcome.unconfirmed.length).toBe(1);
        expect(JSON.parse(oldOutcome.unconfirmed[0]!.payload).reason).toBe("orphan_sweep_in_flight_mutation");
        const status = db.query("SELECT status FROM runs WHERE id = ?").get(oldRunId) as { status: string } | null;
        expect(status?.status).toBe("interrupted");
        expect(countStrings(callIdsOf(env.paths.log)).get("kill-daemon")).toBe(1);
        expect(countStrings(effectIdsOf(env.paths.effect)).get("kill-daemon")).toBe(1);

        await rpc2.request("sessions.subscribe", { sessionId: sid });
        await promptToEnd(rpc2, sid, "after restart", oldRunId);
        const nextRunId = latestTurnRunId(db, sid);
        expect(nextRunId).not.toBe(oldRunId);
        const nextOutcome = outcomesForTool(db, nextRunId, "demo__act");
        expect(nextOutcome.results.length).toBe(1);
        expect(nextOutcome.unconfirmed.length).toBe(0);
        expect(JSON.parse(nextOutcome.results[0]!.payload).ok).toBe(true);
        const logCounts = countStrings(callIdsOf(env.paths.log));
        const effectCounts = countStrings(effectIdsOf(env.paths.effect));
        expect(logCounts.get("kill-daemon")).toBe(1);
        expect(effectCounts.get("kill-daemon")).toBe(1);
        expect(logCounts.get("next-after-restart")).toBe(1);
        expect(effectCounts.get("next-after-restart")).toBe(1);
        expect(allAtMostOnce(callIdsOf(env.paths.log))).toBe(true);
        expect(allAtMostOnce(effectIdsOf(env.paths.effect))).toBe(true);
      } finally {
        rpc.close();
      }
    } finally {
      if (harness) {
        harness.rpc.close();
        await harness.daemon.close().catch(() => undefined);
        harness.db.close();
      }
      if (child.pid && isAlive(child.pid)) killPids([child.pid]);
    }
    expect(await waitAllDead(casePids(env), 4_500)).toEqual([]);
  }, 15_000);
});
