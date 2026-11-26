import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import type { Row } from "../src/store.ts";
import { DARK_THEME, LIGHT_THEME, resolveTheme } from "../src/theme.ts";
import { createTranscript } from "../src/views/transcript.ts";
import { ev, mount, waitFor, waitForFrame } from "./tui-harness.ts";

test("resolveTheme selects dark, light, and falls back to dark", () => {
  expect(resolveTheme()).toBe(DARK_THEME);
  expect(resolveTheme("dark")).toBe(DARK_THEME);
  expect(resolveTheme("light")).toBe(LIGHT_THEME);
  expect(resolveTheme("LIGHT")).toBe(LIGHT_THEME);
  expect(resolveTheme("unknown")).toBe(DARK_THEME);
});

test("auto-mode banner shows in auto mode and hides in build and plan modes", async () => {
  const { setup, fake, attached } = await mount({}, 80);
  try {
    await setup.waitForVisualIdle();
    expect(setup.captureCharFrame()).not.toContain("AUTO MODE");

    fake.push(ev(1, { type: "mode.changed", mode: "build", by: "user" }));
    await waitForFrame(setup, (f) => f.includes("build"));
    expect(setup.captureCharFrame()).not.toContain("AUTO MODE");

    fake.push(ev(2, { type: "mode.changed", mode: "plan", by: "user" }));
    await waitForFrame(setup, (f) => f.includes("plan"));
    expect(setup.captureCharFrame()).not.toContain("AUTO MODE");

    fake.push(ev(3, { type: "mode.changed", mode: "auto", by: "user" }));
    await waitForFrame(setup, (f) => f.includes("AUTO MODE"));
    expect(setup.captureCharFrame()).toContain("AUTO MODE · tools approved automatically within kernel policy");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("quiet verifier hides passed rows until ctrl+o, while failed rows always render", async () => {
  const { setup, fake, attached } = await mount({}, 80);
  try {
    await setup.waitForVisualIdle();
    fake.push(ev(1, { type: "verifier", turnId: "t1", passed: true, detail: "all checks green" }));
    fake.push(ev(2, { type: "verifier", turnId: "t1", passed: false, detail: "lint failed" }));
    await waitForFrame(setup, (f) => f.includes("FAILED lint failed"));
    expect(setup.captureCharFrame()).not.toContain("passed all checks green");

    setup.mockInput.pressKey("o", { ctrl: true });
    await waitForFrame(setup, (f) => f.includes("passed all checks green"));
    expect(setup.captureCharFrame()).toContain("FAILED lint failed");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("incremental transcript render preserves existing children across identical and streaming renders", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24, exitOnCtrlC: false });
  try {
    const transcript = createTranscript(setup.renderer);
    setup.renderer.root.add(transcript.node);
    const rows: Row[] = [
      { kind: "user", key: "u1", turnId: "t1", text: "hi" },
      { kind: "command-output", key: "c1", name: "note", text: "saved" },
      { kind: "assistant", key: "live-t1:text", itemId: "live-t1:text", turnId: "t1", text: "hel", live: true },
    ];
    const opts = { showReasoning: false, fullOutput: false };
    transcript.render(rows, opts);
    const childrenBefore = transcript.node.getChildren();
    expect(childrenBefore).toHaveLength(3);

    transcript.render(rows, opts);
    const childrenSame = transcript.node.getChildren();
    expect(childrenSame[0]).toBe(childrenBefore[0]);
    expect(childrenSame[1]).toBe(childrenBefore[1]);
    expect(childrenSame[2]).toBe(childrenBefore[2]);

    const streamed: Row[] = [
      rows[0]!,
      rows[1]!,
      { kind: "assistant", key: "live-t1:text", itemId: "live-t1:text", turnId: "t1", text: "hello world", live: true },
    ];
    transcript.render(streamed, opts);
    const childrenStreamed = transcript.node.getChildren();
    expect(childrenStreamed[0]).toBe(childrenBefore[0]);
    expect(childrenStreamed[1]).toBe(childrenBefore[1]);
    expect(childrenStreamed[2]).toBe(childrenBefore[2]);

    await setup.waitForVisualIdle();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("┃ you: hi");
    expect(frame).toContain("cmd (note): saved");
    expect(frame).toContain("hello world");
  } finally {
    await setup.dispose();
  }
});

test("ask_user number shortcut selects choice on empty input while free text still submits", async () => {
  const answers: unknown[] = [];
  const { setup, fake, attached } = await mount({
    "askUser.respond": (params) => {
      answers.push(params);
      return { accepted: true };
    },
  }, 80);
  try {
    fake.push(ev(1, { type: "ask.opened", askId: "q1", turnId: "t1", kind: "ask_user", title: "which db?", choices: ["sqlite", "postgres"] }));
    await waitForFrame(setup, (f) => f.includes("2. postgres"));
    setup.mockInput.pressKey("2");
    await waitFor(() => answers.length === 1);
    expect(answers[0]).toEqual({ sessionId: "s1", askId: "q1", answer: "postgres" });

    fake.push(ev(2, { type: "ask.resolved", askId: "q1", decision: "once", by: { clientId: "c1", kind: "human" } }));
    fake.push(ev(3, { type: "ask.opened", askId: "q2", turnId: "t1", kind: "ask_user", title: "which db?", choices: ["sqlite", "postgres"] }));
    await waitForFrame(setup, (f) => f.includes("which db?"));
    await setup.mockInput.typeText("postgres please");
    setup.mockInput.pressEnter();
    await waitFor(() => answers.length === 2);
    expect(answers[1]).toEqual({ sessionId: "s1", askId: "q2", answer: "postgres please" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("approval queue badge shows 1 of 2 when multiple asks are open", async () => {
  const { setup, fake, attached } = await mount({}, 80);
  try {
    fake.push(ev(1, { type: "ask.opened", askId: "a1", turnId: "t1", kind: "tool", tool: "run_cmd", title: "first ask", argHash: "h1" }));
    fake.push(ev(2, { type: "ask.opened", askId: "a2", turnId: "t1", kind: "tool", tool: "edit_file", title: "second ask", argHash: "h2" }));
    await waitForFrame(setup, (f) => f.includes("1 of 2"));
    expect(setup.captureCharFrame()).toContain("first ask");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("picker ctrl+r renames and ctrl+d archives while a filter is active", async () => {
  const renamed: unknown[] = [];
  const archived: unknown[] = [];
  const { setup, attached } = await mount({
    "sessions.get": () => ({ session: { sessionId: "s1", projectRoot: "/repo", mode: "build" } }),
    "sessions.list": () => ({
      sessions: [
        { sessionId: "s2", projectRoot: "/repo", title: "alpha-task", mode: "build" },
        { sessionId: "s3", projectRoot: "/repo", title: "beta-task", mode: "build" },
      ],
    }),
    "sessions.rename": (params) => {
      renamed.push(params);
      return {};
    },
    "sessions.archive": (params) => {
      archived.push(params);
      return {};
    },
  }, 90);
  try {
    await setup.waitForVisualIdle();
    setup.mockInput.pressKey("s", { ctrl: true });
    await waitForFrame(setup, (f) => f.includes("alpha-task") && f.includes("beta-task"));

    await setup.mockInput.typeText("beta");
    await waitForFrame(setup, (f) => f.includes("filter: beta") && !f.includes("alpha-task"));

    setup.mockInput.pressKey("r", { ctrl: true });
    await waitForFrame(setup, (f) => f.includes("rename to: beta-task"));
    await setup.mockInput.typeText("-v2");
    setup.mockInput.pressEnter();
    await waitFor(() => renamed.length === 1);
    expect(renamed[0]).toEqual({ sessionId: "s3", title: "beta-task-v2" });

    setup.mockInput.pressKey("d", { ctrl: true });
    await waitForFrame(setup, (f) => f.includes("archive beta-task-v2? (y/n)"));
    setup.mockInput.pressKey("y");
    await waitFor(() => archived.length === 1);
    expect(archived[0]).toEqual({ sessionId: "s3" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("status bar sanitizes hostile escape sequences in session model and mode", async () => {
  const { setup, fake, attached } = await mount({}, 100);
  try {
    fake.push(ev(1, { type: "model.changed", model: "bad\x1b]52;c;SGVsbG8=\x07model\x1b[2J" }));
    await waitForFrame(setup, (f) => f.includes("badmodel"));
    const frame = setup.captureCharFrame();
    expect(frame).not.toContain("SGVsbG8");
    expect(frame).not.toContain("\x1b");
    expect(frame).not.toContain("[2J");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
