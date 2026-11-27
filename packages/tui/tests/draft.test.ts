import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { runTui } from "../src/app.ts";
import { ev, lastCall, makeFakeClient, waitFor, waitForFrame } from "./tui-harness.ts";

const CREATED = {
  sessionId: "created-1",
  projectRoot: "/repo",
  mode: "build",
  archived: false,
  costUsd: 0,
  turnCount: 0,
  lastActivity: 1,
  unread: false,
};

const MODELS = {
  providers: [
    { id: "p1", configured: true, keyEnv: "P1_API_KEY", defaultModel: "m1", models: ["m1", "m2"] },
    { id: "p2", configured: false, keyEnv: "P2_API_KEY", defaultModel: "x", models: ["x"] },
  ],
  defaultProvider: "p1",
};

function draftClient(overrides: Record<string, (params: unknown) => unknown> = {}) {
  return makeFakeClient({
    "sessions.create": () => ({ session: { ...CREATED } }),
    "sessions.get": () => ({ session: { ...CREATED } }),
    "sessions.subscribe": () => ({ cursor: 0 }),
    "sessions.unsubscribe": () => ({}),
    "sessions.list": () => ({ sessions: [] }),
    "models.list": () => structuredClone(MODELS),
    ...overrides,
  });
}

test("launching without a session starts a draft with a welcome panel and no session RPC", async () => {
  const setup = await createTestRenderer({ width: 70, height: 24, exitOnCtrlC: false });
  const fake = draftClient();
  const handle = await runTui(fake.client, {
    projectRoot: "/repo",
    model: "p1/m1",
    createRenderer: async () => setup.renderer,
  });
  try {
    await setup.waitForVisualIdle();
    await waitForFrame(setup, (f) => f.includes("koichi") && f.includes("/repo"));
    expect(fake.calls.some((c) => c.method === "sessions.create")).toBe(false);
    expect(fake.calls.some((c) => c.method === "sessions.get")).toBe(false);
    expect(fake.calls.some((c) => c.method === "sessions.subscribe")).toBe(false);
    const frame = setup.captureCharFrame();
    expect(frame).toContain("koichi");
    expect(frame).toContain("/repo");
    expect(frame).toContain("model: p1/m1");
    expect(frame).toContain("new session");
    expect(frame).not.toContain("earlier session");
    await handle.close();
  } finally {
    await setup.dispose();
  }
});

test("first run opens the welcome model picker automatically", async () => {
  const setup = await createTestRenderer({ width: 70, height: 24, exitOnCtrlC: false });
  const fake = draftClient();
  const handle = await runTui(fake.client, {
    projectRoot: "/repo",
    createRenderer: async () => setup.renderer,
  });
  try {
    await setup.waitForVisualIdle();
    await waitForFrame(setup, (f) => f.includes("Welcome: pick a provider and model"));
    expect(fake.calls.some((c) => c.method === "sessions.create")).toBe(false);
    await handle.close();
  } finally {
    await setup.dispose();
  }
});

test("a draft shows the welcome panel and /rename explains itself", async () => {
  const setup = await createTestRenderer({ width: 70, height: 24, exitOnCtrlC: false });
  const fake = draftClient();
  const handle = await runTui(fake.client, {
    projectRoot: "/repo",
    model: "p1/m1",
    createRenderer: async () => setup.renderer,
  });
  try {
    await setup.waitForVisualIdle();
    await waitForFrame(setup, (f) => f.includes("model: p1/m1"));
    await setup.mockInput.typeText("/rename my task");
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("nothing to rename yet"));
    expect(fake.calls.some((c) => c.method === "sessions.rename")).toBe(false);
    expect(fake.calls.some((c) => c.method === "sessions.create")).toBe(false);
    await handle.close();
  } finally {
    await setup.dispose();
  }
});

test("the first message creates the session with the welcome model and folder", async () => {
  const setup = await createTestRenderer({ width: 70, height: 24, exitOnCtrlC: false });
  let createdParams: unknown;
  let pendingBeforeCreate = false;
  const fake = draftClient({
    "sessions.create": (p) => {
      createdParams = p;
      pendingBeforeCreate = handle.store.getSnapshot().rows.some((r) => r.kind === "user" && (r as { text: string }).text === "hi");
      return { session: { ...CREATED } };
    },
  });
  const handle = await runTui(fake.client, {
    projectRoot: "/repo",
    model: "p1/m1",
    createRenderer: async () => setup.renderer,
  });
  try {
    await setup.waitForVisualIdle();
    await waitForFrame(setup, (f) => f.includes("model: p1/m1"));
    await setup.mockInput.typeText("hi");
    setup.mockInput.pressEnter();
    await waitFor(() => fake.calls.some((c) => c.method === "prompt"));
    expect(pendingBeforeCreate).toBe(true);
    expect(createdParams).toEqual({ projectRoot: "/repo", mode: "build", model: "p1/m1" });
    expect(lastCall(fake, "prompt")!.params).toEqual({ sessionId: "created-1", text: "hi" });
    fake.push(ev(2, { type: "user_message", turnId: "t1", text: "hi" }, "created-1"));
    await waitFor(() => handle.store.getSnapshot().rows.some((r) => r.kind === "user"));
    await handle.close();
    expect(fake.calls.some((c) => c.method === "sessions.delete")).toBe(false);
  } finally {
    await setup.dispose();
  }
});

test("enter with no model keeps the text and opens the model picker", async () => {
  const setup = await createTestRenderer({ width: 70, height: 24, exitOnCtrlC: false });
  const fake = draftClient();
  const handle = await runTui(fake.client, {
    projectRoot: "/repo",
    createRenderer: async () => setup.renderer,
  });
  try {
    await setup.waitForVisualIdle();
    await waitForFrame(setup, (f) => f.includes("Welcome: pick a provider and model"));
    setup.mockInput.pressEscape();
    await waitForFrame(setup, (f) => !f.includes("Welcome: pick a provider and model"));
    await setup.mockInput.typeText("hi");
    setup.mockInput.pressEnter();
    await waitForFrame(
      setup,
      (f) => f.includes("pick a model") && f.includes("model · now default") && f.split("\n").some((l) => l.includes("❯ hi")),
    );
    expect(fake.calls.some((c) => c.method === "sessions.create")).toBe(false);
    await handle.close();
  } finally {
    await setup.dispose();
  }
});

test("draft /effort remembers without any session RPC", async () => {
  const setup = await createTestRenderer({ width: 70, height: 24, exitOnCtrlC: false });
  const fake = draftClient();
  const remembered: Record<string, unknown>[] = [];
  const handle = await runTui(fake.client, {
    projectRoot: "/repo",
    model: "p1/m1",
    remember: (p) => {
      remembered.push(p);
    },
    createRenderer: async () => setup.renderer,
  });
  try {
    await setup.waitForVisualIdle();
    await waitForFrame(setup, (f) => f.includes("model: p1/m1"));
    await setup.mockInput.typeText("/effort high");
    setup.mockInput.pressEnter();
    await waitFor(() => handle.store.getSnapshot().effort === "high");
    expect(remembered).toEqual([{ effort: "high" }]);
    expect(fake.calls.some((c) => c.method === "sessions.setModel")).toBe(false);
    expect(fake.calls.some((c) => c.method === "sessions.create")).toBe(false);
    await handle.close();
  } finally {
    await setup.dispose();
  }
});

test("ctrl+n from a live session unsubscribes and lands on a draft welcome panel", async () => {
  const setup = await createTestRenderer({ width: 70, height: 24, exitOnCtrlC: false });
  const fake = draftClient({
    "sessions.get": () => ({ session: { ...CREATED, sessionId: "s1", model: "p1/m1" } }),
  });
  const handle = await runTui(fake.client, {
    sessionId: "s1",
    createRenderer: async () => setup.renderer,
  });
  try {
    await setup.waitForVisualIdle();
    setup.mockInput.pressKey("n", { ctrl: true });
    await waitFor(() => lastCall(fake, "sessions.unsubscribe") !== undefined);
    await waitForFrame(setup, (f) => f.includes("koichi") && f.includes("new session"));
    expect(lastCall(fake, "sessions.unsubscribe")!.params).toEqual({ sessionId: "s1" });
    expect(fake.calls.some((c) => c.method === "sessions.create")).toBe(false);
    await handle.close();
  } finally {
    await setup.dispose();
  }
});

test("picking an unconfigured provider keeps the picker open with a no-key hint", async () => {
  const setup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false });
  const fake = draftClient();
  const handle = await runTui(fake.client, {
    projectRoot: "/repo",
    createRenderer: async () => setup.renderer,
  });
  try {
    await setup.waitForVisualIdle();
    await waitForFrame(setup, (f) => f.includes("Welcome: pick a provider and model"));
    await setup.mockInput.typeText("x");
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("P2_API_KEY") && f.includes("Welcome: pick a provider and model"));
    expect(fake.calls.some((c) => c.method === "sessions.setModel")).toBe(false);
    expect(fake.calls.some((c) => c.method === "sessions.create")).toBe(false);
    await handle.close();
  } finally {
    await setup.dispose();
  }
});
