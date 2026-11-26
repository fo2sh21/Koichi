import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { attachTui } from "../src/app.ts";
import { TuiStore } from "../src/store.ts";
import type { DaemonClient, Notification } from "../../../src/client/types.ts";

interface RecordedCall {
  method: string;
  params: unknown;
}

function makeFakeClient(): { client: DaemonClient; calls: RecordedCall[]; push(n: Notification): void } {
  const calls: RecordedCall[] = [];
  const queue: Notification[] = [];
  let wake: (() => void) | null = null;
  const client: DaemonClient = {
    hello: {},
    auth: null,
    async request<T>(method: string, params: unknown): Promise<T> {
      calls.push({ method, params });
      if (method === "prompt") return { disposition: "started", turnId: "t9" } as T;
      if (method === "approvals.respond") return { accepted: true } as T;
      return {} as T;
    },
    notifications(): AsyncIterable<Notification> {
      const next = async (): Promise<IteratorResult<Notification>> => {
        while (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
        return { value: queue.shift()!, done: false };
      };
      return {
        [Symbol.asyncIterator](): AsyncIterator<Notification> {
          return { next };
        },
      };
    },
    closed: new Promise<void>(() => {}),
    async close(): Promise<void> {},
  };
  return {
    client,
    calls,
    push(n: Notification): void {
      queue.push(n);
      if (wake) wake();
    },
  };
}

function ev(cursor: number, item: Record<string, unknown>): Notification {
  return { method: "event", params: { sessionId: "s1", cursor, item } };
}

test("transcript renders messages tool edits and approval diff", async () => {
  const setup = await createTestRenderer({ width: 60, height: 30, exitOnCtrlC: false });
  const { renderer, mockInput, waitForVisualIdle, captureCharFrame } = setup;
  const fake = makeFakeClient();
  const store = new TuiStore("s1");
  store.setSession({ mode: "build", model: "m" });
  const attached = attachTui(fake.client, "s1", store, renderer);
  renderer.root.add(attached.root);
  try {
    fake.push(ev(1, { type: "user_message", turnId: "t1", text: "hello bot" }));
    fake.push(ev(2, { type: "assistant_message", turnId: "t1", itemId: "m1", text: "hello human" }));
    fake.push(ev(3, {
      type: "tool_result",
      turnId: "t1",
      itemId: "i9",
      tool: "edit_file",
      status: "ok",
      summary: "patched",
      edit: { path: "src/a.ts", added: 3, removed: 1 },
    }));
    fake.push(ev(4, {
      type: "ask.opened",
      askId: "a1",
      turnId: "t1",
      kind: "tool",
      tool: "run_cmd",
      title: "run tests",
      argHash: "h1",
      diffPreview: "--- a\n+++ b\n@@\n-old\n+new\n",
    }));
    await waitForVisualIdle();
    const frame = captureCharFrame();
    expect(frame).toContain("hello bot");
    expect(frame).toContain("hello human");
    expect(frame).toContain("src/a.ts");
    expect(frame).toContain("run tests");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("approval key and submit send daemon requests", async () => {
  const setup = await createTestRenderer({ width: 60, height: 30, exitOnCtrlC: false });
  const { renderer, mockInput, waitForVisualIdle } = setup;
  const fake = makeFakeClient();
  const store = new TuiStore("s1");
  const attached = attachTui(fake.client, "s1", store, renderer);
  renderer.root.add(attached.root);
  try {
    fake.push(ev(1, {
      type: "ask.opened",
      askId: "a1",
      turnId: "t1",
      kind: "tool",
      title: "run tests",
      argHash: "h1",
    }));
    await waitForVisualIdle();
    mockInput.pressEscape();
    await sleep(350);
    await waitForVisualIdle();
    mockInput.pressKey("1");
    await waitFor(() => fake.calls.some((c) => c.method === "approvals.respond"));
    expect(fake.calls.find((c) => c.method === "approvals.respond")).toMatchObject({
      method: "approvals.respond",
      params: { sessionId: "s1", askId: "a1", argHash: "h1", decision: "once" },
    });
    attached.focusInput();
    await mockInput.typeText("do the thing");
    mockInput.pressEnter();
    await waitFor(() => fake.calls.some((c) => c.method === "prompt"));
    expect(fake.calls.find((c) => c.method === "prompt")).toMatchObject({
      params: { sessionId: "s1", text: "do the thing" },
    });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("ctrl+c interrupts a running turn then exits on second press", async () => {
  const setup = await createTestRenderer({ width: 60, height: 30, exitOnCtrlC: false });
  const { renderer, mockInput, waitForVisualIdle, captureCharFrame } = setup;
  const fake = makeFakeClient();
  const store = new TuiStore("s1");
  const attached = attachTui(fake.client, "s1", store, renderer);
  renderer.root.add(attached.root);
  try {
    fake.push(ev(1, { type: "turn.started", turnId: "t1", mode: "build", model: "m" }));
    await waitForVisualIdle();
    mockInput.pressCtrlC();
    await waitFor(() => fake.calls.some((c) => c.method === "turn.interrupt"));
    fake.push(ev(2, { type: "turn.ended", turnId: "t1", status: "interrupted" }));
    await waitForVisualIdle();
    mockInput.pressCtrlC();
    await waitForVisualIdle();
    expect(captureCharFrame()).toContain("again to exit");
    mockInput.pressCtrlC();
    await attached.closed;
  } finally {
    await setup.dispose();
  }
});

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("waitFor timed out");
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
