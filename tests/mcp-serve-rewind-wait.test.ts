import { describe, expect, test } from "bun:test";
import type { DaemonConnection, SessionTracker } from "../src/runtime/mcp-serve/daemon.ts";
import { sendMessage, startRun } from "../src/runtime/mcp-serve/session-tools.ts";
import { SessionView } from "../src/runtime/mcp-serve/session-view.ts";

const TURN = "s1-t1";

function cutTurnOn(view: SessionView): void {
  view.apply({ type: "turn.started", turnId: TURN, mode: "build", model: "m" }, 1);
  view.apply({ type: "user_message", turnId: TURN, text: "first prompt" }, 2);
  view.apply({ type: "assistant_message", turnId: TURN, itemId: "m1", text: "answer to cut" }, 3);
  view.apply({ type: "turn.ended", turnId: TURN, status: "succeeded" }, 4);
  view.apply({ type: "session.updated", fields: { rewound: { turnId: TURN, cutSeq: 1, cutEventId: 1 } } }, 5);
}

function fakeConnection(afterStarted: (view: SessionView) => void): { connection: DaemonConnection; tracker: SessionTracker } {
  const view = new SessionView();
  const tracker: SessionTracker = {
    sessionId: "s1",
    generation: 0,
    view,
    caughtUp: true,
    error: null,
    waiters: new Set(),
    version: 0,
  };
  const connection = {
    async request(method: string): Promise<unknown> {
      switch (method) {
        case "sessions.create":
          return { session: { sessionId: "s1" } };
        case "prompt":
        case "turn.steer":
          afterStarted(view);
          return { disposition: "started", turnId: TURN };
        case "sessions.get":
          return { session: { costUsd: 0 } };
        case "held.list":
          return { held: [] };
        default:
          throw new Error(`unexpected method ${method}`);
      }
    },
    async ensureSession(): Promise<SessionTracker> {
      return tracker;
    },
    assertTrackerLive(): void {},
    async waitForEvent(): Promise<void> {
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  } as unknown as DaemonConnection;
  return { connection, tracker };
}

describe("mcp-serve waits when a rewind cuts the awaited turn", () => {
  test("start_run returns idle once the awaited turn was cut", async () => {
    const { connection } = fakeConnection(cutTurnOn);
    const out = await startRun(connection, { prompt: "first prompt", projectRoot: "proj", waitSeconds: 0 });
    expect(out).toEqual({ sessionId: "s1", state: "idle", costUsd: 0 });
  });

  test("send_message returns idle once the awaited turn was cut", async () => {
    const { connection } = fakeConnection(cutTurnOn);
    const out = await sendMessage(connection, { sessionId: "s1", text: "second prompt", waitSeconds: 0 });
    expect(out).toEqual({ sessionId: "s1", state: "idle", steered: false, costUsd: 0 });
  });

  test("before the awaited turn is seen the wait still says running", async () => {
    const started = fakeConnection(() => {});
    const run = await startRun(started.connection, { prompt: "first prompt", projectRoot: "proj", waitSeconds: 0 });
    expect(run).toMatchObject({ sessionId: "s1", state: "running" });
    expect(started.tracker.view.isTurnActive()).toBe(false);
    const sent = await sendMessage(started.connection, { sessionId: "s1", text: "second prompt", waitSeconds: 0 });
    expect(sent).toMatchObject({ sessionId: "s1", state: "running", steered: false });
  });
});
