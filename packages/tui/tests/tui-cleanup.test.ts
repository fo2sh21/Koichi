import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { runTui } from "../src/app.ts";
import { createSessionCleanup } from "../src/session-cleanup.ts";
import { ev, makeFakeClient, waitFor } from "./tui-harness.ts";

function fakeSessionClient(overrides: Record<string, (params: unknown) => unknown> = {}) {
  return makeFakeClient({
    "sessions.create": () => ({
      session: {
        sessionId: "created-1",
        projectRoot: "/repo",
        mode: "build",
        archived: false,
        costUsd: 0,
        turnCount: 0,
        lastActivity: 1,
        unread: false,
      },
    }),
    "sessions.get": (p) => ({
      session: {
        sessionId: (p as { sessionId: string }).sessionId,
        projectRoot: "/repo",
        mode: "build",
        archived: false,
        costUsd: 0,
        turnCount: 0,
        lastActivity: 1,
        unread: false,
      },
    }),
    "sessions.subscribe": () => ({ cursor: 0 }),
    "sessions.unsubscribe": () => ({}),
    "sessions.delete": (p) => ({ sessionId: (p as { sessionId: string }).sessionId }),
    ...overrides,
  });
}

test("exiting runTui without sending a prompt creates and deletes nothing", async () => {
  const setup = await createTestRenderer({ width: 70, height: 24, exitOnCtrlC: false });
  const fake = fakeSessionClient();
  const handle = await runTui(fake.client, {
    projectRoot: "/repo",
    createRenderer: async () => setup.renderer,
  });
  try {
    await setup.waitForVisualIdle();
    await handle.close();
  } finally {
    await setup.dispose();
  }
  expect(fake.calls.some((c) => c.method === "sessions.create")).toBe(false);
  const deletes = fake.calls.filter((c) => c.method === "sessions.delete");
  expect(deletes).toEqual([]);
});

test("quitting runTui via /quit without sending a prompt deletes nothing", async () => {
  const setup = await createTestRenderer({ width: 70, height: 24, exitOnCtrlC: false });
  const fake = fakeSessionClient();
  const handle = await runTui(fake.client, {
    projectRoot: "/repo",
    model: "p1/m1",
    createRenderer: async () => setup.renderer,
  });
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("/quit");
    setup.mockInput.pressEnter();
    await handle.closed;
  } finally {
    await setup.dispose();
  }
  const deletes = fake.calls.filter((c) => c.method === "sessions.delete");
  expect(deletes).toEqual([]);
});

test("sending a prompt in runTui keeps the freshly-created session", async () => {
  const setup = await createTestRenderer({ width: 70, height: 24, exitOnCtrlC: false });
  const fake = fakeSessionClient();
  const handle = await runTui(fake.client, {
    projectRoot: "/repo",
    model: "p1/m1",
    createRenderer: async () => setup.renderer,
  });
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("hello koichi");
    setup.mockInput.pressEnter();
    await waitFor(() => fake.calls.some((c) => c.method === "prompt"));
    await handle.close();
  } finally {
    await setup.dispose();
  }
  expect(fake.calls.some((c) => c.method === "sessions.delete")).toBe(false);
});

test("attaching runTui to an existing sessionId or titled session does not delete it", async () => {
  const setup1 = await createTestRenderer({ width: 70, height: 24, exitOnCtrlC: false });
  const fake1 = fakeSessionClient();
  const handle1 = await runTui(fake1.client, {
    sessionId: "existing-1",
    createRenderer: async () => setup1.renderer,
  });
  try {
    await setup1.waitForVisualIdle();
    await handle1.close();
  } finally {
    await setup1.dispose();
  }
  expect(fake1.calls.some((c) => c.method === "sessions.create")).toBe(false);
  expect(fake1.calls.some((c) => c.method === "sessions.delete")).toBe(false);

  const setup2 = await createTestRenderer({ width: 70, height: 24, exitOnCtrlC: false });
  const fake2 = fakeSessionClient();
  const handle2 = await runTui(fake2.client, {
    projectRoot: "/repo",
    title: "Keep me",
    createRenderer: async () => setup2.renderer,
  });
  try {
    await setup2.waitForVisualIdle();
    await handle2.close();
  } finally {
    await setup2.dispose();
  }
  expect(fake2.calls.some((c) => c.method === "sessions.create")).toBe(false);
  expect(fake2.calls.some((c) => c.method === "sessions.delete")).toBe(false);
});

test("replayed user message marks the created session used", async () => {
  const setup = await createTestRenderer({ width: 70, height: 24, exitOnCtrlC: false });
  const fake = fakeSessionClient();
  const handle = await runTui(fake.client, {
    projectRoot: "/repo",
    model: "p1/m1",
    createRenderer: async () => setup.renderer,
  });
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("hello");
    setup.mockInput.pressEnter();
    await waitFor(() => fake.calls.some((c) => c.method === "prompt"));
    fake.push(ev(2, { type: "user_message", turnId: "t1", text: "from elsewhere" }, "created-1"));
    await waitFor(() => handle.store.getSnapshot().rows.some((r) => r.kind === "user"));
    await handle.close();
  } finally {
    await setup.dispose();
  }
  expect(fake.calls.some((c) => c.method === "sessions.delete")).toBe(false);
});

test("createSessionCleanup tracks only the created session and deletes best-effort", async () => {
  const fake = fakeSessionClient({
    "sessions.delete": () => {
      throw new Error("gone");
    },
  });
  const c1 = createSessionCleanup(fake.client, {});
  c1.trackCreated("s-new");
  c1.markUsed("s-other");
  await c1.cleanup();
  await c1.cleanup();
  expect(fake.calls.filter((c) => c.method === "sessions.delete")).toEqual([
    { method: "sessions.delete", params: { sessionId: "s-new" } },
  ]);
});
