import { expect, test } from "bun:test";
import { TuiStore } from "../src/store.ts";
import { AskController, askChoices } from "../src/asks.ts";
import { ListPicker } from "../src/listpicker.ts";
import { statusText } from "../src/views/status.ts";
import { listLines } from "../src/views/listpicker.ts";
import { createSessionCleanup } from "../src/session-cleanup.ts";
import type { DaemonClient } from "../../../src/client/types.ts";
import type { InputView } from "../src/views/input.ts";

function ev(cursor: number, item: Record<string, unknown>) {
  return { sessionId: "s1", cursor, item };
}

function fakeClient(handler: (method: string, params: unknown) => unknown): DaemonClient & { calls: { method: string; params: unknown }[] } {
  const calls: { method: string; params: unknown }[] = [];
  return {
    calls,
    hello: {},
    auth: null,
    async request<T>(method: string, params: unknown): Promise<T> {
      calls.push({ method, params });
      return (await handler(method, params)) as T;
    },
    notifications: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }),
    closed: new Promise<void>(() => {}),
    async close(): Promise<void> {},
  } as DaemonClient & { calls: { method: string; params: unknown }[] };
}

function fakeInput(): InputView {
  const node = { focused: true, plainText: "", blur() { node.focused = false; } };
  return { node, container: {}, focus() { node.focused = true; }, clear() {} } as unknown as InputView;
}

test("pending prompt shows as a starting user row until the event lands", () => {
  const s = new TuiStore("s1");
  s.addPending("hi");
  expect(s.getSnapshot().turnState).toBe("starting");
  expect(s.getSnapshot().rows.at(-1)).toMatchObject({ kind: "user", text: "hi", pending: true });
  s.applyNotification("event", ev(1, { type: "user_message", turnId: "t1", text: "hi" }));
  const rows = s.getSnapshot().rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]!).not.toHaveProperty("pending", true);
});

test("clearPending drops the row after a failed send", () => {
  const s = new TuiStore("s1");
  s.addPending("hi");
  s.clearPending();
  expect(s.getSnapshot().rows).toHaveLength(0);
  expect(s.getSnapshot().turnState).toBe("idle");
});

test("an answered ask_user marks its tool row answered", () => {
  const s = new TuiStore("s1");
  s.applyNotification("event", ev(1, { type: "turn.started", turnId: "t1" }));
  s.applyNotification("event", ev(2, { type: "tool_call", turnId: "t1", itemId: "c1", tool: "ask_user", title: "which db?" }));
  s.applyNotification("event", ev(3, { type: "ask.opened", askId: "q1", turnId: "t1", kind: "ask_user", title: "which db?" }));
  s.applyNotification("event", ev(4, { type: "ask.resolved", askId: "q1", decision: "answered", by: { clientId: "c", kind: "human" } }));
  expect(s.getSnapshot().rows.find((r) => r.kind === "tool")).toMatchObject({ status: "ok", summary: "answered" });
});

test("verification asks offer accept or reject only", () => {
  const choices = askChoices({ askId: "a", turnId: "t", kind: "verification", title: "x", argHash: "h" });
  expect(choices.map((c) => c.decision)).toEqual(["once", "deny"]);
  expect(askChoices({ askId: "a", turnId: "t", kind: "tool", title: "x", argHash: "h" }).map((c) => c.decision)).toEqual(["once", "run", "session_grant", "session", "deny"]);
});

test("asks that can't be granted for the session hide that choice", () => {
  expect(askChoices({ askId: "a", turnId: "t", kind: "tool", title: "x", argHash: "h", grantable: false }).map((c) => c.decision)).toEqual(["once", "session_grant", "session", "deny"]);
});

test("a rejected approval keeps the card open with the error", async () => {
  const store = new TuiStore("s1");
  store.applyNotification("event", ev(1, { type: "ask.opened", askId: "a1", turnId: "t1", kind: "tool", title: "Run", argHash: "h1" }));
  const client = fakeClient(() => { throw new Error("stale argHash"); });
  const asks = new AskController({ client, store, input: fakeInput(), sid: () => "s1", paint: () => {} });
  await asks.answer(store.getSnapshot().asks[0]!, "once");
  expect(store.getSnapshot().asks).toHaveLength(1);
  expect(asks.viewState().error).toContain("stale argHash");
  expect(asks.viewState().busy).toBe(false);
});

test("a not-accepted answer is shown, not swallowed", async () => {
  const store = new TuiStore("s1");
  store.applyNotification("event", ev(1, { type: "ask.opened", askId: "a1", turnId: "t1", kind: "tool", title: "Run", argHash: "h1" }));
  const client = fakeClient(() => ({ accepted: false, outcome: "already_resolved" }));
  const asks = new AskController({ client, store, input: fakeInput(), sid: () => "s1", paint: () => {} });
  await asks.answer(store.getSnapshot().asks[0]!, "run");
  expect(asks.viewState().error).toContain("already_resolved");
});

test("list picker filters, skips disabled items and allows custom values", () => {
  const p = new ListPicker();
  let picked = "";
  p.show({
    title: "model",
    allowCustom: true,
    items: [
      { value: "a/one", label: "one" },
      { value: "b/two", label: "two", disabled: true },
    ],
    onPick: (v) => { picked = v; },
  });
  for (const ch of "two") p.handleKey({ name: ch, sequence: ch });
  const out = p.handleKey({ name: "return" });
  expect(out.type === "pick" ? out.value : out.type).not.toBe("b/two");
  p.show({ title: "model", allowCustom: true, items: [], onPick: (v) => { picked = v; } });
  for (const ch of "x/y") p.handleKey({ name: ch, sequence: ch });
  const custom = p.handleKey({ name: "return" });
  expect(custom).toEqual({ type: "pick", value: "x/y" });
  expect(p.handleKey({ name: "escape" }).type).toBe("close");
  void picked;
});

test("status text never exceeds the width", () => {
  const snap = new TuiStore("s1");
  snap.setSession({ mode: "build", model: "opencode-go/muse-spark-1.3-contributor", effort: "xhigh", title: "a long session title here", projectRoot: "D:/work/project", costUsd: 0.0123 });
  for (const width of [30, 60, 80, 140]) {
    const t = statusText(snap.getSnapshot(), width);
    expect(t.left.length + t.right.length + 2).toBeLessThanOrEqual(Math.max(10, width - 2) + 2);
  }
  const wide = statusText(snap.getSnapshot(), 200);
  expect(wide.left).toContain("effort xhigh");
  expect(wide.right).toContain("project");
});

test("cleanup deletes unused new sessions but keeps used ones", async () => {
  const client = fakeClient(() => ({}));
  const c = createSessionCleanup(client, {});
  c.trackCreated("s1");
  c.trackNew("s2");
  c.trackNew("s3");
  c.markUsed("s3");
  await c.cleanup();
  expect(client.calls.map((x) => (x.params as { sessionId: string }).sessionId).sort()).toEqual(["s1", "s2"]);
});

test("a denied tool call settles its row as denied", () => {
  const s = new TuiStore("s1");
  s.applyNotification("event", ev(1, { type: "turn.started", turnId: "t1" }));
  s.applyNotification("event", ev(2, { type: "tool_call", turnId: "t1", itemId: "42", tool: "list_dir", title: "C:/" }));
  s.applyNotification("event", ev(3, { type: "ask.resolved", askId: "p42", decision: "denied", by: { clientId: "k", kind: "kernel" } }));
  expect(s.getSnapshot().rows.find((r) => r.kind === "tool")).toMatchObject({ status: "denied" });
});

test("tool rows still running when a turn ends are marked not run", () => {
  const s = new TuiStore("s1");
  s.applyNotification("event", ev(1, { type: "turn.started", turnId: "t1" }));
  s.applyNotification("event", ev(2, { type: "tool_call", turnId: "t1", itemId: "7", tool: "read_file", title: "x" }));
  s.applyNotification("event", ev(3, { type: "turn.ended", turnId: "t1", status: "interrupted" }));
  expect(s.getSnapshot().rows.find((r) => r.kind === "tool")).toMatchObject({ status: "not run" });
});

test("list picker shows each provider as its own header line", () => {
  const p = new ListPicker();
  p.show({ title: "model", items: [{ value: "a/1", label: "1", group: "a" }, { value: "a/2", label: "2", group: "a" }, { value: "b/3", label: "3", group: "b" }], onPick: () => {} });
  const text = listLines(p, 10).map((l) => l.content);
  expect(text.slice(1)).toEqual(["a", ">  1", "   2", "b", "   3"]);
});

test("asks that always ask hide the session choice", () => {
  expect(askChoices({ askId: "a", turnId: "t", kind: "tool", title: "x", argHash: "h", sessionAllowable: false }).map((c) => c.decision)).toEqual(["once", "run", "deny"]);
});
