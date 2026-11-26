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

async function mount(): Promise<{ setup: Awaited<ReturnType<typeof createTestRenderer>>; fake: ReturnType<typeof makeFakeClient>; attached: ReturnType<typeof attachTui> }> {
  const setup = await createTestRenderer({ width: 60, height: 30, exitOnCtrlC: false });
  const fake = makeFakeClient();
  const store = new TuiStore("s1");
  const attached = attachTui(fake.client, "s1", store, setup.renderer);
  setup.renderer.root.add(attached.root);
  return { setup, fake, attached };
}

function callOf(fake: ReturnType<typeof makeFakeClient>, method: string): RecordedCall | undefined {
  return fake.calls.find((c) => c.method === method);
}

const ASK = { type: "ask.opened", askId: "a1", turnId: "t1", kind: "tool", title: "run tests", argHash: "h1" };

test("approval keys answer without leaving the prompt first, then the prompt gets focus back", async () => {
  const { setup, fake, attached } = await mount();
  const { mockInput, waitForVisualIdle } = setup;
  try {
    fake.push(ev(1, ASK));
    await waitForVisualIdle();
    mockInput.pressKey("1");
    await waitFor(() => callOf(fake, "approvals.respond") !== undefined);
    expect(callOf(fake, "approvals.respond")!.params).toEqual({ sessionId: "s1", askId: "a1", argHash: "h1", decision: "once" });
    fake.push(ev(2, { type: "ask.resolved", askId: "a1", decision: "once", by: { clientId: "c1", kind: "human" } }));
    await waitForVisualIdle();
    await mockInput.typeText("do the thing");
    mockInput.pressEnter();
    await waitFor(() => callOf(fake, "prompt") !== undefined);
    expect(callOf(fake, "prompt")!.params).toEqual({ sessionId: "s1", text: "do the thing" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("n opens a deny reason that is sent with the denial", async () => {
  const { setup, fake, attached } = await mount();
  const { mockInput, waitForVisualIdle } = setup;
  try {
    fake.push(ev(1, ASK));
    await waitForVisualIdle();
    mockInput.pressKey("n");
    await waitForVisualIdle();
    await mockInput.typeText("too risky");
    mockInput.pressEnter();
    await waitFor(() => callOf(fake, "approvals.respond") !== undefined);
    expect(callOf(fake, "approvals.respond")!.params).toEqual({ sessionId: "s1", askId: "a1", argHash: "h1", decision: "deny", reason: "too risky" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("ask_user choices answer by number", async () => {
  const { setup, fake, attached } = await mount();
  const { mockInput, waitForVisualIdle, captureCharFrame } = setup;
  try {
    fake.push(ev(1, { type: "ask.opened", askId: "q1", turnId: "t1", kind: "ask_user", title: "which db?", choices: ["sqlite", "postgres"] }));
    await waitForVisualIdle();
    expect(captureCharFrame()).toContain("2. postgres");
    await mockInput.typeText("postgres please");
    mockInput.pressEnter();
    await waitFor(() => callOf(fake, "askUser.respond") !== undefined);
    expect(callOf(fake, "askUser.respond")!.params).toEqual({ sessionId: "s1", askId: "q1", answer: "postgres please" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("during a turn enter steers and esc interrupts; ctrl+c twice exits when idle", async () => {
  const { setup, fake, attached } = await mount();
  const { mockInput, waitForVisualIdle, captureCharFrame } = setup;
  try {
    fake.push(ev(1, { type: "turn.started", turnId: "t1", mode: "build", model: "m" }));
    await waitForVisualIdle();
    await mockInput.typeText("also run lint");
    mockInput.pressEnter();
    await waitFor(() => callOf(fake, "turn.steer") !== undefined);
    expect(callOf(fake, "turn.steer")!.params).toEqual({ sessionId: "s1", text: "also run lint" });
    expect(callOf(fake, "prompt")).toBeUndefined();
    mockInput.pressEscape();
    await waitFor(() => callOf(fake, "turn.interrupt") !== undefined);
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

test("escape sequences in model text render inert", async () => {
  const { setup, fake, attached } = await mount();
  const { waitForVisualIdle, captureCharFrame } = setup;
  try {
    fake.push(ev(1, { type: "assistant_message", turnId: "t1", itemId: "m1", text: "safe]52;c;aGk=[2Jtext" }));
    await waitForVisualIdle();
    const frame = captureCharFrame();
    expect(frame).toContain("safetext");
    expect(frame).not.toContain("52;c");
  } finally {
    await attached.close();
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

test("a command result renders its output lines and exit code", async () => {
  const { setup, fake, attached } = await mount();
  const { waitForVisualIdle, captureCharFrame } = setup;
  try {
    const out = JSON.stringify({ exitCode: 1, output: "one\ntwo\nthree\nfour\nfive\n", truncated: false });
    fake.push(ev(1, { type: "tool_call", turnId: "t1", itemId: "c1", tool: "run_cmd", title: "bun test", args: {} }));
    fake.push(ev(2, { type: "tool_result", turnId: "t1", itemId: "c1", tool: "run_cmd", status: "error", summary: out, output: out }));
    fake.push(ev(3, { type: "tool_result", turnId: "t1", itemId: "e1", tool: "edit_file", status: "ok", summary: "patched", edit: { path: "src/a.ts", added: 3, removed: 1 } }));
    await waitForVisualIdle();
    const frame = captureCharFrame();
    expect(frame).toContain("run_cmd bun test · error · exit 1");
    expect(frame).toContain("2 more lines");
    expect(frame).toContain("five");
    expect(frame).not.toContain("exitCode");
    expect(frame).toContain("src/a.ts +3 -1");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
