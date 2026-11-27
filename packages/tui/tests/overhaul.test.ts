import { expect, test } from "bun:test";
import { ev, lastCall, mount, waitFor, waitForFrame } from "./tui-harness.ts";

const ASK = { type: "ask.opened", askId: "a1", turnId: "t1", kind: "tool", title: "Read C:/ (outside the project)", argHash: "h1" };
const SESSION = (id: string, extra: Record<string, unknown> = {}) => ({
  session: { sessionId: id, projectRoot: "/repo", mode: "build", model: "p1/m1", ...extra },
});
const MODELS = {
  providers: [
    { id: "p1", configured: true, defaultModel: "m1", models: ["m1", "m2"] },
    { id: "p2", configured: false, defaultModel: "x", models: ["x"] },
  ],
  defaultProvider: "p1",
};

test("a sent prompt shows at once as sending, then becomes the real row", async () => {
  const { setup, fake, attached } = await mount();
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("hello there");
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("hello there") && f.includes("(sending…)") && f.includes("starting"));
    expect(lastCall(fake, "prompt")!.params).toEqual({ sessionId: "s1", text: "hello there" });
    fake.push(ev(1, { type: "turn.started", turnId: "t9" }));
    fake.push(ev(2, { type: "user_message", turnId: "t9", text: "hello there" }));
    await waitForFrame(setup, (f) => f.includes("hello there") && !f.includes("(sending…)"));
    expect(setup.captureCharFrame().split("hello there").length).toBe(2);
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("the approval card offers only valid choices and 3 denies", async () => {
  const { setup, fake, attached } = await mount();
  try {
    fake.push(ev(1, ASK));
    await waitForFrame(setup, (f) => f.includes("Allow for the rest of this turn"));
    const frame = setup.captureCharFrame();
    expect(frame).toContain("outside the project");
    expect(frame.toLowerCase()).not.toContain("project-wide");
    setup.mockInput.pressKey("3");
    await waitFor(() => lastCall(fake, "approvals.respond") !== undefined);
    expect(lastCall(fake, "approvals.respond")!.params).toEqual({ sessionId: "s1", askId: "a1", argHash: "h1", decision: "deny" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("arrow keys move the selection and enter picks it", async () => {
  const { setup, fake, attached } = await mount();
  try {
    fake.push(ev(1, ASK));
    await waitForFrame(setup, (f) => f.includes("❯ 1. Allow once"));
    setup.mockInput.pressArrow("down");
    await waitForFrame(setup, (f) => f.includes("❯ 2. Allow for the rest"));
    setup.mockInput.pressEnter();
    await waitFor(() => lastCall(fake, "approvals.respond") !== undefined);
    expect((lastCall(fake, "approvals.respond")!.params as { decision: string }).decision).toBe("run");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("tab then typing denies with the text as instructions", async () => {
  const { setup, fake, attached } = await mount();
  try {
    fake.push(ev(1, ASK));
    await setup.waitForVisualIdle();
    setup.mockInput.pressTab();
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("use list_dir instead");
    setup.mockInput.pressEnter();
    await waitFor(() => lastCall(fake, "approvals.respond") !== undefined);
    expect(lastCall(fake, "approvals.respond")!.params).toEqual({ sessionId: "s1", askId: "a1", argHash: "h1", decision: "deny", reason: "use list_dir instead" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("/model lists configured providers and switches the model", async () => {
  const { setup, fake, attached } = await mount({
    "models.list": () => MODELS,
    "sessions.setModel": (p) => ({ model: (p as { model: string }).model }),
  });
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("/model");
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("m2") && f.includes("no key"));
    await setup.mockInput.typeText("m2");
    await setup.waitForVisualIdle();
    setup.mockInput.pressEnter();
    await waitFor(() => lastCall(fake, "sessions.setModel") !== undefined);
    expect(lastCall(fake, "sessions.setModel")!.params).toEqual({ sessionId: "s1", model: "p1/m2" });
    await waitForFrame(setup, (f) => f.includes("p1/m2"));
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("/effort picks a level and keeps the model", async () => {
  const { setup, fake, attached } = await mount({
    "models.list": () => MODELS,
    "sessions.setModel": (p) => p,
  });
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("/effort");
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("xhigh"));
    await setup.mockInput.typeText("high");
    await setup.waitForVisualIdle();
    setup.mockInput.pressEnter();
    await waitFor(() => lastCall(fake, "sessions.setModel") !== undefined);
    expect(lastCall(fake, "sessions.setModel")!.params).toEqual({ sessionId: "s1", model: "p1/m1", effort: "high" });
    await waitForFrame(setup, (f) => f.includes("effort high"));
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("shift+tab toggles plan and build", async () => {
  const { setup, fake, attached } = await mount({ "sessions.setMode": (p) => ({ mode: (p as { mode: string }).mode }) });
  try {
    await setup.waitForVisualIdle();
    setup.mockInput.pressTab({ shift: true });
    await waitFor(() => lastCall(fake, "sessions.setMode") !== undefined);
    expect(lastCall(fake, "sessions.setMode")!.params).toEqual({ sessionId: "s1", mode: "plan" });
    await waitForFrame(setup, (f) => f.includes("mode: plan"));
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("ctrl+n creates a session in the same folder and switches to it", async () => {
  const { setup, fake, attached } = await mount({
    "sessions.get": (p) => SESSION((p as { sessionId: string }).sessionId),
    "sessions.create": () => SESSION("s2"),
  });
  try {
    await setup.waitForVisualIdle();
    setup.mockInput.pressKey("n", { ctrl: true });
    await waitFor(() => (lastCall(fake, "sessions.subscribe")?.params as { sessionId?: string } | undefined)?.sessionId === "s2");
    expect(lastCall(fake, "sessions.create")!.params).toEqual({ projectRoot: "/repo", mode: "build" });
    expect(lastCall(fake, "sessions.unsubscribe")!.params).toEqual({ sessionId: "s1" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("/folder starts a session in another folder", async () => {
  const { setup, fake, attached } = await mount({
    "sessions.get": (p) => SESSION((p as { sessionId: string }).sessionId),
    "sessions.create": (p) => SESSION("s3", { projectRoot: (p as { projectRoot: string }).projectRoot }),
  });
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("/folder sub");
    setup.mockInput.pressEnter();
    await waitFor(() => lastCall(fake, "sessions.create") !== undefined);
    expect((lastCall(fake, "sessions.create")!.params as { projectRoot: string }).projectRoot).toBe("/repo/sub");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("/rename renames the session", async () => {
  const { setup, fake, attached } = await mount({ "sessions.rename": () => ({}) });
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("/rename my task");
    setup.mockInput.pressEnter();
    await waitFor(() => lastCall(fake, "sessions.rename") !== undefined);
    expect(lastCall(fake, "sessions.rename")!.params).toEqual({ sessionId: "s1", title: "my task" });
    await waitForFrame(setup, (f) => f.includes("my task"));
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("the session picker creates with n and deletes with d then y", async () => {
  let listed = [
    { sessionId: "s1", projectRoot: "/repo", title: "first", mode: "build", turnCount: 2 },
    { sessionId: "s5", projectRoot: "/repo", title: "old one", mode: "build", turnCount: 1 },
  ];
  const { setup, fake, attached } = await mount({
    "sessions.get": (p) => SESSION((p as { sessionId: string }).sessionId),
    "sessions.list": () => ({ sessions: listed }),
    "sessions.delete": (p) => {
      listed = listed.filter((s) => s.sessionId !== (p as { sessionId: string }).sessionId);
      return {};
    },
    "sessions.create": () => SESSION("s6"),
  });
  try {
    await setup.waitForVisualIdle();
    setup.mockInput.pressKey("s", { ctrl: true });
    await waitForFrame(setup, (f) => f.includes("old one"));
    setup.mockInput.pressArrow("down");
    await setup.waitForVisualIdle();
    setup.mockInput.pressKey("d");
    await waitForFrame(setup, (f) => f.includes("for good?"));
    setup.mockInput.pressKey("y");
    await waitFor(() => lastCall(fake, "sessions.delete") !== undefined);
    await waitForFrame(setup, (f) => !f.includes("old one"));
    setup.mockInput.pressKey("n");
    await waitFor(() => lastCall(fake, "sessions.create") !== undefined);
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("? on an empty prompt opens help, and types normally otherwise", async () => {
  const { setup, fake, attached } = await mount();
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("?");
    await waitForFrame(setup, (f) => f.includes("ctrl+n new session"));
    setup.mockInput.pressEscape();
    await waitForFrame(setup, (f) => !f.includes("ctrl+n new session"));
    await setup.mockInput.typeText("why?");
    setup.mockInput.pressEnter();
    await waitFor(() => lastCall(fake, "prompt") !== undefined);
    expect(lastCall(fake, "prompt")!.params).toEqual({ sessionId: "s1", text: "why?" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("a long one-line tool output collapses until ctrl+o", async () => {
  const { setup, fake, attached } = await mount();
  try {
    const long = JSON.stringify({ entries: Array.from({ length: 80 }, (_, i) => ({ path: `entry-${i}` })) });
    fake.push(ev(1, { type: "turn.started", turnId: "t1" }));
    fake.push(ev(2, { type: "tool_call", turnId: "t1", itemId: "5", tool: "search_corpus", title: "." }));
    fake.push(ev(3, { type: "tool_result", turnId: "t1", itemId: "5", tool: "search_corpus", status: "ok", summary: long, output: long }));
    await waitForFrame(setup, (f) => f.includes("ctrl+o for all"));
    expect(setup.captureCharFrame()).not.toContain("entry-79");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
