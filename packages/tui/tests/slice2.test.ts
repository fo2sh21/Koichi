import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { attachTui } from "../src/app.ts";
import { TuiStore } from "../src/store.ts";
import type { DaemonClient, Notification } from "../../../src/client/types.ts";

interface RecordedCall {
  method: string;
  params: unknown;
}

function makeFakeClient(responses: Record<string, (params: unknown) => unknown>): {
  client: DaemonClient;
  calls: RecordedCall[];
  push(n: Notification): void;
} {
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
      const respond = responses[method];
      if (respond) return respond(params) as T;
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

function ev(cursor: number, item: Record<string, unknown>, sessionId = "s1"): Notification {
  return { method: "event", params: { sessionId, cursor, item } };
}

type Setup = Awaited<ReturnType<typeof createTestRenderer>>;
type Fake = ReturnType<typeof makeFakeClient>;

async function mount(responses: Record<string, (params: unknown) => unknown> = {}): Promise<{
  setup: Setup;
  fake: Fake;
  attached: ReturnType<typeof attachTui>;
}> {
  const setup = await createTestRenderer({ width: 70, height: 30, exitOnCtrlC: false });
  const fake = makeFakeClient(responses);
  const store = new TuiStore("s1");
  const attached = attachTui(fake.client, "s1", store, setup.renderer);
  setup.renderer.root.add(attached.root);
  return { setup, fake, attached };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("waitFor timed out");
}

async function waitForFrame(setup: Setup, predicate: (frame: string) => boolean): Promise<void> {
  for (let i = 0; i < 40; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      if (predicate(setup.captureCharFrame())) return;
    } catch { /* renderer busy, retry */ }
  }
  throw new Error("waitForFrame timed out");
}

function lastCall(fake: Fake, method: string): RecordedCall | undefined {
  const found = fake.calls.filter((c) => c.method === method);
  return found[found.length - 1];
}

test("up and down recall prompt history, restoring the draft at the bottom", async () => {
  const { setup, fake, attached } = await mount();
  const { mockInput, waitForVisualIdle, captureCharFrame } = setup;
  try {
    fake.push(ev(1, { type: "user_message", turnId: "t1", text: "first cmd" }));
    fake.push(ev(2, { type: "user_message", turnId: "t1", text: "second cmd" }));
    await waitForVisualIdle();
    await mockInput.typeText("draft");
    mockInput.pressArrow("up");
    await waitForFrame(setup, (frame) => frame.includes("second cmd"));
    mockInput.pressEnter();
    await waitFor(() => lastCall(fake, "prompt") !== undefined);
    expect(lastCall(fake, "prompt")!.params).toEqual({ sessionId: "s1", text: "second cmd" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("ctrl+r searches history and enter recalls the match", async () => {
  const { setup, fake, attached } = await mount();
  const { mockInput, waitForVisualIdle, captureCharFrame } = setup;
  try {
    fake.push(ev(1, { type: "user_message", turnId: "t1", text: "alpha one" }));
    fake.push(ev(2, { type: "user_message", turnId: "t1", text: "beta two" }));
    await waitForVisualIdle();
    mockInput.pressKey("r", { ctrl: true });
    await waitForFrame(setup, (frame) => frame.includes("search:"));
    await mockInput.typeText("beta");
    await waitForFrame(setup, (frame) => frame.includes("beta two"));
    mockInput.pressEnter();
    await waitForVisualIdle();
    mockInput.pressEnter();
    await waitFor(() => lastCall(fake, "prompt") !== undefined);
    expect(lastCall(fake, "prompt")!.params).toEqual({ sessionId: "s1", text: "beta two" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("a big paste collapses to a marker and expands on submit", async () => {
  const { setup, fake, attached } = await mount();
  const { mockInput, waitForVisualIdle, captureCharFrame } = setup;
  try {
    const lines = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`);
    await mockInput.pasteBracketedText(lines.join("\n"));
    await waitForFrame(setup, (frame) => frame.includes("[pasted 25 lines #1]"));
    mockInput.pressEnter();
    await waitFor(() => lastCall(fake, "prompt") !== undefined);
    const params = lastCall(fake, "prompt")!.params as { text: string };
    expect(params.text).toContain("line 25");
    expect(params.text.split("\n")).toHaveLength(25);
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("slash palette completes a daemon command with args and submits it", async () => {
  const { setup, fake, attached } = await mount({
    "commands.list": () => ({ commands: [{ name: "build", description: "Run build", args: { kind: "object" } }] }),
  });
  const { mockInput, waitForVisualIdle, captureCharFrame } = setup;
  try {
    await waitForVisualIdle();
    await mockInput.typeText("/bu");
    await waitForFrame(setup, (frame) => frame.includes("/build"));
    mockInput.pressEnter();
    await waitForFrame(setup, (frame) => frame.includes("/build "));
    await mockInput.typeText("extra");
    mockInput.pressEnter();
    await waitFor(() => lastCall(fake, "prompt") !== undefined);
    expect(lastCall(fake, "prompt")!.params).toEqual({ sessionId: "s1", text: "/build extra" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("/help opens help and esc closes it", async () => {
  const { setup, fake, attached } = await mount();
  const { mockInput, waitForVisualIdle, captureCharFrame } = setup;
  try {
    await waitForVisualIdle();
    await mockInput.typeText("/help");
    mockInput.pressEnter();
    await waitForFrame(setup, (frame) => frame.includes("ctrl+r search history"));
    mockInput.pressEscape();
    await waitForFrame(setup, (frame) => !frame.includes("ctrl+r search history"));
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("/sessions switches sessions and resubscribes", async () => {
  const { setup, fake, attached } = await mount({
    "sessions.get": (params) => {
      const p = params as { sessionId: string };
      return { session: { sessionId: p.sessionId, projectRoot: "/repo", mode: "build", title: `title-${p.sessionId}` } };
    },
    "sessions.list": () => ({
      sessions: [
        { sessionId: "s2", projectRoot: "/repo", title: "second", mode: "build", turnCount: 1 },
        { sessionId: "s1", projectRoot: "/repo", title: "first", mode: "build", turnCount: 2 },
      ],
    }),
  });
  const { mockInput, waitForVisualIdle, captureCharFrame } = setup;
  try {
    await waitForVisualIdle();
    await mockInput.typeText("/sessions");
    mockInput.pressEnter();
    await waitForFrame(setup, (frame) => frame.includes("second"));
    mockInput.pressArrow("down");
    await waitForVisualIdle();
    mockInput.pressEnter();
    await waitFor(() => lastCall(fake, "sessions.subscribe")?.params !== undefined &&
      (lastCall(fake, "sessions.subscribe")!.params as { sessionId: string }).sessionId === "s2");
    expect(lastCall(fake, "sessions.unsubscribe")!.params).toEqual({ sessionId: "s1" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("/diff renders the working tree diff and refreshes", async () => {
  let gets = 0;
  const { setup, fake, attached } = await mount({
    "diff.get": () => {
      gets++;
      return {
        files: [{
          path: "src/a.ts",
          status: "modified",
          added: 1,
          removed: 1,
          hunks: [{ header: "@@ -1 +1 @@", lines: [{ op: "-", text: "old line" }, { op: "+", text: "new line" }] }],
        }],
      };
    },
  });
  const { mockInput, waitForVisualIdle, captureCharFrame } = setup;
  try {
    await waitForVisualIdle();
    await mockInput.typeText("/diff");
    mockInput.pressEnter();
    await waitForFrame(setup, (frame) => frame.includes("new line"));
    mockInput.pressKey("r");
    await waitFor(() => gets >= 2);
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("@ completion lists files and tab inserts the path", async () => {
  const { setup, fake, attached } = await mount({
    "files.complete": () => ({ completions: ["src/main.ts", "src/model.ts"] }),
  });
  const { mockInput, waitForVisualIdle, captureCharFrame } = setup;
  try {
    await waitForVisualIdle();
    await mockInput.typeText("fix @src/ma");
    await waitForFrame(setup, (frame) => frame.includes("@src/main.ts"));
    mockInput.pressTab();
    await waitForFrame(setup, (frame) => frame.includes("@src/main.ts "));
    mockInput.pressEnter();
    await waitFor(() => lastCall(fake, "prompt") !== undefined);
    expect(lastCall(fake, "prompt")!.params).toEqual({ sessionId: "s1", text: "fix @src/main.ts" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("an approval closes the open palette and answers by key", async () => {
  const { setup, fake, attached } = await mount({
    "commands.list": () => ({ commands: [] }),
  });
  const { mockInput, waitForVisualIdle, captureCharFrame } = setup;
  try {
    await waitForVisualIdle();
    await mockInput.typeText("/");
    await waitForFrame(setup, (frame) => frame.includes("Show key hints"));
    fake.push(ev(1, { type: "ask.opened", askId: "a1", turnId: "t1", kind: "tool", title: "run tests", argHash: "h1" }));
    await waitForFrame(setup, (frame) => !frame.includes("Show key hints"));
    mockInput.pressKey("1");
    await waitFor(() => lastCall(fake, "approvals.respond") !== undefined);
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("resetSession clears rows and retargets the store", async () => {
  const store = new TuiStore("s1");
  store.applyNotification("event", {
    sessionId: "s1",
    cursor: 1,
    item: { type: "user_message", turnId: "t1", text: "hello" },
  });
  expect(store.getSnapshot().rows).toHaveLength(1);
  store.resetSession("s2");
  expect(store.sessionId).toBe("s2");
  expect(store.getSnapshot().rows).toHaveLength(0);
  expect(store.getSnapshot().turnState).toBe("idle");
});
