import { expect, test } from "bun:test";
import { TuiStore } from "../src/store.ts";
import { AskController } from "../src/asks.ts";
import type { DaemonClient } from "../../../src/client/types.ts";
import type { InputView } from "../src/views/input.ts";

function ev(cursor: number, item: Record<string, unknown>) {
  return { sessionId: "s1", cursor, item };
}

function fakeClient(): DaemonClient & { calls: { method: string; params: unknown }[] } {
  const calls: { method: string; params: unknown }[] = [];
  return {
    calls,
    hello: {},
    auth: null,
    async request<T>(method: string, params: unknown): Promise<T> {
      calls.push({ method, params });
      return { accepted: true } as T;
    },
    notifications: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }),
    closed: new Promise<void>(() => {}),
    async close(): Promise<void> {},
  } as DaemonClient & { calls: { method: string; params: unknown }[] };
}

function fakeInput(focused = false): InputView {
  const node = { focused, plainText: "", blur() { node.focused = false; } };
  return {
    node,
    container: {},
    focus() { node.focused = true; },
    clear() { node.plainText = ""; },
  } as unknown as InputView;
}

const toolAsk = { type: "ask.opened", askId: "a1", turnId: "t1", kind: "tool", tool: "run_cmd", title: "rm x", argHash: "h1" };

function setupToolAsk() {
  const store = new TuiStore("s1");
  store.applyNotification("event", ev(1, toolAsk));
  const client = fakeClient();
  const input = fakeInput();
  const asks = new AskController({ client, store, input, sid: () => "s1", paint: () => {} });
  asks.syncFocus();
  return { store, client, input, asks };
}

const tick = () => new Promise((r) => setTimeout(r, 20));

test("submit 1 applies allow-once instead of denying", async () => {
  const { client, asks } = setupToolAsk();
  expect(asks.submit("1")).toBe(true);
  await tick();
  const call = client.calls.find((c) => c.method === "approvals.respond");
  expect(call).toBeDefined();
  expect(call!.params).toMatchObject({ decision: "once" });
  expect(call!.params).not.toHaveProperty("reason");
});

test("submit y applies allow-once instead of denying", async () => {
  const { client, asks } = setupToolAsk();
  expect(asks.submit("y")).toBe(true);
  await tick();
  expect(client.calls.find((c) => c.method === "approvals.respond")?.params).toMatchObject({ decision: "once" });
});

test("submit 2 applies the run choice", async () => {
  const { client, asks } = setupToolAsk();
  expect(asks.submit("2")).toBe(true);
  await tick();
  expect(client.calls.find((c) => c.method === "approvals.respond")?.params).toMatchObject({ decision: "run" });
});

test("submit 3 denies without instructions", async () => {
  const { client, asks } = setupToolAsk();
  expect(asks.submit("3")).toBe(true);
  await tick();
  const params = client.calls.find((c) => c.method === "approvals.respond")?.params as Record<string, unknown>;
  expect(params).toMatchObject({ decision: "deny" });
  expect(params).not.toHaveProperty("reason");
});

test("deny mode submit 1 denies without a reason and never approves", async () => {
  const { client, asks } = setupToolAsk();
  asks.key({ name: "d", preventDefault() {} });
  expect(asks.denyMode()).toBe(true);
  expect(asks.submit("1")).toBe(true);
  await tick();
  const call = client.calls.find((c) => c.method === "approvals.respond");
  expect(call?.params).toMatchObject({ decision: "deny" });
  expect(call?.params).not.toHaveProperty("reason");
});

test("free text still denies with instructions", async () => {
  const { client, asks } = setupToolAsk();
  expect(asks.submit("use a real browser")).toBe(true);
  await tick();
  expect(client.calls.find((c) => c.method === "approvals.respond")?.params).toMatchObject({
    decision: "deny",
    reason: "use a real browser",
  });
});

test("verification submit keeps current rules", async () => {
  const store = new TuiStore("s1");
  store.applyNotification("event", ev(1, { type: "ask.opened", askId: "v1", turnId: "t1", kind: "verification", title: "x", argHash: "h9" }));
  const client = fakeClient();
  const asks = new AskController({ client, store, input: fakeInput(), sid: () => "s1", paint: () => {} });
  expect(asks.submit("1")).toBe(true);
  await tick();
  expect(client.calls.find((c) => c.method === "approvals.respond")).toBeUndefined();
});
