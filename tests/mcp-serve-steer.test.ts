import { describe, expect, test } from "bun:test";
import type { EventItem } from "../src/protocol/events.ts";
import type { Provider } from "../src/providers/types.ts";
import type { DaemonConnection, SessionTracker } from "../src/runtime/mcp-serve/daemon.ts";
import { sendMessage } from "../src/runtime/mcp-serve/session-tools.ts";
import { SessionView } from "../src/runtime/mcp-serve/session-view.ts";
import { data, setupServe } from "./mcp-serve-harness.ts";

function fakeConnection(
  view: SessionView,
  steerResult: { sessionId: string; disposition?: "started" | "steered"; turnId?: string },
  steps: EventItem[][],
): { connection: DaemonConnection; waits: () => number } {
  const tracker: SessionTracker = { sessionId: "s1", generation: 1, view, caughtUp: true, error: null, waiters: new Set(), version: 0 };
  let step = 0;
  const connection = {
    async ensureSession() {
      return tracker;
    },
    async request(method: string, params: any) {
      if (method === "turn.steer") return steerResult;
      if (method === "sessions.get") return { session: { costUsd: 0 } };
      if (method === "held.list") return { sessionId: params.sessionId, held: [] };
      if (method === "diff.get") return { files: [] };
      throw new Error(`unexpected request ${method}`);
    },
    async waitForEvent() {
      const batch = steps[step++] ?? [];
      for (const item of batch) {
        view.apply(item);
        tracker.version += 1;
      }
    },
    assertTrackerLive() {},
  } as unknown as DaemonConnection;
  return { connection, waits: () => step };
}

describe("mcp-serve steer disposition", () => {
  test("send_message waits for the new turn when the daemon started one", async () => {
    const view = new SessionView();
    view.apply({ type: "turn.started", turnId: "t1", mode: "build", model: "m" });
    view.apply({ type: "assistant_message", turnId: "t1", itemId: "i1", text: "old answer" });
    const steps: EventItem[][] = [
      [{ type: "turn.ended", turnId: "t1", status: "succeeded" }],
      [
        { type: "turn.started", turnId: "t2", mode: "build", model: "m" },
        { type: "assistant_message", turnId: "t2", itemId: "i2", text: "new answer" },
        { type: "turn.ended", turnId: "t2", status: "succeeded" },
      ],
    ];
    const { connection, waits } = fakeConnection(view, { sessionId: "s1", disposition: "started", turnId: "t2" }, steps);
    const out = await sendMessage(connection, { sessionId: "s1", text: "follow up", waitSeconds: 5 });
    expect(out).toMatchObject({ state: "finished", answer: "new answer", steered: false });
    expect(waits()).toBe(2);
  });

  test("send_message waits on the running turn when the daemon steered it", async () => {
    const view = new SessionView();
    view.apply({ type: "turn.started", turnId: "t1", mode: "build", model: "m" });
    const steps: EventItem[][] = [
      [
        { type: "assistant_message", turnId: "t1", itemId: "i1", text: "steered answer" },
        { type: "turn.ended", turnId: "t1", status: "succeeded" },
      ],
    ];
    const { connection, waits } = fakeConnection(view, { sessionId: "s1", disposition: "steered", turnId: "t1" }, steps);
    const out = await sendMessage(connection, { sessionId: "s1", text: "change", waitSeconds: 5 });
    expect(out).toMatchObject({ state: "finished", answer: "steered answer", steered: true });
    expect(waits()).toBeGreaterThanOrEqual(1);
  });

  test("turn.steer says whether it started or steered and names the turn", async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const provider: Provider = {
      id: "gate",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
      async *send() {
        calls += 1;
        if (calls === 1) {
          await gate;
          yield { type: "text", delta: "first" } as const;
        } else {
          yield { type: "text", delta: "steered" } as const;
        }
        yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } } as const;
        yield { type: "finish", reason: "stop" } as const;
      },
    };
    const h = await setupServe(() => provider);
    try {
      const conn = h.value().connection;
      const created = await conn.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot: h.root,
        mode: "build",
        attended: true,
      });
      const sessionId = created.session.sessionId;
      const first = await conn.request<{ sessionId: string; disposition?: string; turnId?: string }>("turn.steer", {
        sessionId,
        text: "start",
      });
      expect(first).toEqual({ sessionId, disposition: "started", turnId: first.turnId });
      expect(typeof first.turnId).toBe("string");
      const second = await conn.request<{ sessionId: string; disposition?: string; turnId?: string }>("turn.steer", {
        sessionId,
        text: "change",
      });
      expect(second).toEqual({ sessionId, disposition: "steered", turnId: first.turnId });
      release();
      let state = "";
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const checked = data(await h.value().call("check_run", { sessionId, waitSeconds: 0 }));
        state = checked.state as string;
        if (state === "finished") break;
      }
      expect(state).toBe("finished");
    } finally {
      await h.cleanup();
    }
  });
});
