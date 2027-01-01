import { describe, expect, test } from "bun:test";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import type { EventItem } from "../src/protocol/events.ts";
import { SessionView } from "../src/runtime/mcp-serve/session-view.ts";
import { data, setupServe } from "./mcp-serve-harness.ts";
import { scripted } from "./scripted-provider.ts";

const final = (text: string) => ({ finalAnswer: text, stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 });
const write = (path: string, content: string) => ({
  proposals: [{ tool: "write_file", args: { path, content } }],
  stopReason: "continue" as const,
  tokensIn: 1,
  tokensOut: 1,
});
const run = (command: string) => ({
  proposals: [{ tool: "run_cmd", args: { command } }],
  stopReason: "continue" as const,
  tokensIn: 1,
  tokensOut: 1,
});
const PASS_TEST = ['import test from "node:test";', 'test("ok", () => {});', ""].join("\n");

describe("mcp-serve rewind to a mid-turn checkpoint", () => {
  test("a kept turn without its end is idle, keeps its messages and re-rewinds", () => {
    const view = new SessionView();
    const apply = (item: EventItem, cursor: number): void => view.apply(item, cursor);
    apply({ type: "turn.started", turnId: "s-t1", mode: "build", model: "m" }, 1);
    apply({ type: "user_message", turnId: "s-t1", text: "first prompt" }, 2);
    apply({ type: "assistant_message", turnId: "s-t1", itemId: "m1", text: "cut answer" }, 5);
    apply({ type: "turn.ended", turnId: "s-t1", status: "succeeded" }, 6);
    apply({ type: "session.updated", fields: { rewound: { turnId: "s-t1", cutSeq: 3, cutEventId: 3 } } }, 7);
    expect(view.runState()).toBe("idle");
    expect(view.isTurnActive()).toBe(false);
    expect(view.turnId).toBeUndefined();
    expect(view.answer).toBeUndefined();
    expect(view.reason).toBeUndefined();
    expect(view.messages()).toEqual([{ role: "user", text: "first prompt", turnId: "s-t1" }]);

    apply({ type: "turn.started", turnId: "s-t2", mode: "build", model: "m" }, 8);
    apply({ type: "user_message", turnId: "s-t2", text: "second prompt" }, 9);
    apply({ type: "assistant_message", turnId: "s-t2", itemId: "m2", text: "new answer" }, 10);
    expect(view.runState()).toBe("running");
    expect(view.isTurnActive()).toBe(true);
    apply({ type: "turn.ended", turnId: "s-t2", status: "succeeded" }, 11);
    expect(view.runState()).toBe("finished");
    expect(view.answer).toBe("new answer");
    expect(view.isTurnActive()).toBe(false);

    apply({ type: "session.updated", fields: { rewound: { turnId: "s-t2", cutSeq: 8, cutEventId: 8 } } }, 12);
    expect(view.runState()).toBe("idle");
    expect(view.isTurnActive()).toBe(false);
    expect(view.answer).toBeUndefined();
    expect(view.reason).toBeUndefined();
    expect(view.messages()).toEqual([{ role: "user", text: "first prompt", turnId: "s-t1" }]);
  });

  test("rewinding to a PRE_EXEC checkpoint leaves the session idle and readable", async () => {
    const provider = scripted([
      write("check.test.mjs", PASS_TEST),
      run("node --test check.test.mjs"),
      final("first answer"),
      final("new answer"),
    ]);
    const h = await setupServe(() => provider);
    let human: DaemonClient | null = null;
    try {
      const started = data(await h.value().call("start_run", { prompt: "first prompt", projectRoot: h.root }));
      const sessionId = started.sessionId as string;
      expect(started).toMatchObject({ state: "finished", answer: "first answer" });
      const list = await h.value().connection.request<{ checkpoints: { checkpointId: string; label?: string; trigger?: string }[] }>("rewind.list", { sessionId });
      const preExec = list.checkpoints.find((c) => (c.label ?? "").includes("write_file")) ?? list.checkpoints.find((c) => c.trigger === "PRE_EXEC");
      expect(preExec).toBeDefined();
      human = await connectLocal({ stateDir: h.stateDir }, { name: "human-test", version: "0", kind: "human" });
      await human.request("rewind.apply", { sessionId, checkpointId: preExec!.checkpointId, mode: "conversation" });

      const read = data(await h.value().call("read_session", { sessionId }));
      expect(read.messages).toEqual([{ role: "user", text: "first prompt", turnId: expect.stringContaining("-t1") }]);
      const checked = data(await h.value().call("check_run", { sessionId, waitSeconds: 0 }));
      expect(checked).toEqual({ sessionId, state: "idle", costUsd: expect.any(Number) });
      expect(h.daemon.sessions.get(sessionId)?.turn ?? null).toBeNull();

      const next = data(await h.value().call("send_message", { sessionId, text: "second prompt" }));
      expect(next).toMatchObject({ state: "finished", answer: "new answer" });
      const after = data(await h.value().call("read_session", { sessionId }));
      expect(after.messages.map((m: { text: string }) => m.text)).toEqual(["first prompt", "second prompt", "new answer"]);

      const laterList = await h.value().connection.request<{ checkpoints: { checkpointId: string; label?: string }[] }>("rewind.list", { sessionId });
      const turn2 = laterList.checkpoints.find((c) => c.label === "turn 2 start");
      expect(turn2).toBeDefined();
      await human.request("rewind.apply", { sessionId, checkpointId: turn2!.checkpointId, mode: "conversation" });
      const again = data(await h.value().call("read_session", { sessionId }));
      expect(again.messages.map((m: { text: string }) => m.text)).toEqual(["first prompt"]);
      const checkedAgain = data(await h.value().call("check_run", { sessionId, waitSeconds: 0 }));
      expect(checkedAgain).toEqual({ sessionId, state: "idle", costUsd: expect.any(Number) });
    } finally {
      await human?.close().catch(() => undefined);
      await h.cleanup();
    }
  });
});
