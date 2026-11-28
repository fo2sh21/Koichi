import { expect, test } from "bun:test";
import { TuiStore } from "../src/store.ts";
import { ev, mount, waitForFrame } from "./tui-harness.ts";

test("denied tool rows show the denial reason once", async () => {
  const { setup, fake, attached } = await mount({}, 70);
  try {
    fake.push(ev(1, { type: "tool_call", turnId: "t1", itemId: "42", tool: "list_dir", title: "C:/", args: {} }));
    fake.push(ev(2, { type: "ask.resolved", askId: "p42", decision: "denied", by: { clientId: "k", kind: "agent" }, reason: "too risky" }));
    await waitForFrame(setup, (f) => f.includes("denied: too risky"));
    const frame = setup.captureCharFrame();
    expect(frame).toContain("· denied");
    expect(frame).toContain("denied: too risky");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("skipped tool rows render the friendly summary", async () => {
  const { setup, fake, attached } = await mount({}, 70);
  try {
    fake.push(ev(1, { type: "tool_call", turnId: "t1", itemId: "7", tool: "run_cmd", title: "second", args: {} }));
    fake.push(ev(2, {
      type: "tool_result",
      turnId: "t1",
      itemId: "7",
      tool: "run_cmd",
      status: "skipped",
      summary: "skipped: an earlier call in this batch failed",
    }));
    await waitForFrame(setup, (f) => f.includes("· skipped"));
    expect(setup.captureCharFrame()).toContain("skipped: an earlier call in this batch failed");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("non-zero exit without ok shows only the exit", async () => {
  const { setup, fake, attached } = await mount({}, 70);
  try {
    fake.push(ev(1, { type: "tool_call", turnId: "t1", itemId: "c1", tool: "run_cmd", title: "bun test", args: {} }));
    fake.push(ev(2, { type: "tool_result", turnId: "t1", itemId: "c1", tool: "run_cmd", status: "ok", summary: "done", exitCode: 1 }));
    await waitForFrame(setup, (f) => f.includes("exit 1"));
    const frame = setup.captureCharFrame();
    expect(frame).toContain("run_cmd bun test · exit 1");
    expect(frame).not.toContain("· ok");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("repeated tool titles render once", async () => {
  const { setup, fake, attached } = await mount({}, 70);
  try {
    fake.push(ev(1, { type: "tool_call", turnId: "t1", itemId: "t1", tool: "todo", title: "todo", args: {} }));
    fake.push(ev(2, { type: "tool_call", turnId: "t1", itemId: "a1", tool: "ask_user", title: "ask_user", args: {} }));
    await waitForFrame(setup, (f) => f.includes("todo · running"));
    const frame = setup.captureCharFrame();
    expect(frame).not.toContain("todo todo");
    expect(frame).not.toContain("ask_user ask_user");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("default verifier detail renders once", async () => {
  const { setup, fake, attached } = await mount({}, 70);
  try {
    fake.push(ev(1, { type: "verifier", turnId: "t1", passed: true, detail: "verified" }));
    fake.push(ev(2, { type: "verifier", turnId: "t1", passed: false, detail: "verification failed" }));
    setup.mockInput.pressKey("o", { ctrl: true });
    await waitForFrame(setup, (f) => f.includes("verify: passed"));
    const frame = setup.captureCharFrame();
    expect(frame).not.toContain("passed verified");
    expect(frame).toContain("verify: FAILED");
    expect(frame).not.toContain("FAILED verification failed");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("one collapsed line uses the singular", async () => {
  const { setup, fake, attached } = await mount({}, 60);
  try {
    const out = JSON.stringify({ exitCode: 0, output: "one\ntwo\nthree\nfour\n" });
    fake.push(ev(1, { type: "tool_call", turnId: "t1", itemId: "c1", tool: "run_cmd", title: "bun test", args: {} }));
    fake.push(ev(2, { type: "tool_result", turnId: "t1", itemId: "c1", tool: "run_cmd", status: "ok", summary: out, output: out }));
    await waitForFrame(setup, (f) => f.includes("more line"));
    const frame = setup.captureCharFrame();
    expect(frame).toContain("1 more line (ctrl+o)");
    expect(frame).not.toContain("1 more lines");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("interrupt renders a muted note without the node id", async () => {
  const { setup, fake, attached } = await mount({}, 70);
  try {
    fake.push(ev(1, { type: "turn.started", turnId: "t1", mode: "build", model: "m" }));
    fake.push(ev(2, { type: "turn.ended", turnId: "t1", status: "interrupted", reason: "interrupted during model(loop-1)" }));
    await waitForFrame(setup, (f) => f.includes("interrupted"));
    const frame = setup.captureCharFrame();
    expect(frame).toContain("interrupted");
    expect(frame).not.toContain("interrupted during");
    expect(frame).not.toContain("model(");
    expect(frame).not.toContain("error");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("interrupt without a reason still renders", () => {
  const store = new TuiStore("s1");
  store.applyNotification("event", ev(1, { type: "turn.started", turnId: "t1" }).params);
  store.applyNotification("event", ev(2, { type: "turn.ended", turnId: "t1", status: "interrupted" }).params);
  const note = store.getSnapshot().rows.find((r) => r.kind === "note");
  expect(note).toMatchObject({ kind: "note", text: "interrupted" });
});

test("transcript scrolls by page and by line", async () => {
  const { setup, fake, attached } = await mount({}, 70);
  try {
    for (let i = 1; i <= 40; i++) {
      fake.push(ev(i, { type: "user_message", turnId: "t1", text: `scroll-line-${i}` }));
    }
    await waitForFrame(setup, (f) => f.includes("scroll-line-40"));
    expect(setup.captureCharFrame()).not.toContain("scroll-line-1");
    await setup.mockInput.typeText("\x1b[5~");
    await waitForFrame(setup, (f) => f.includes("scroll-line-1"));
    await setup.mockInput.typeText("\x1b[6~");
    await waitForFrame(setup, (f) => f.includes("scroll-line-40"));
    const bottom = setup.captureCharFrame();
    setup.mockInput.pressArrow("up", { shift: true });
    await waitForFrame(setup, (f) => f !== bottom);
    setup.mockInput.pressArrow("down", { shift: true });
    await waitForFrame(setup, (f) => f === bottom);
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("approval cards do not swallow page keys", async () => {
  const { setup, fake, attached } = await mount({}, 70);
  try {
    for (let i = 1; i <= 40; i++) {
      fake.push(ev(i, { type: "user_message", turnId: "t1", text: `scroll-card-${i}` }));
    }
    fake.push(ev(41, { type: "ask.opened", askId: "a1", turnId: "t1", kind: "tool", tool: "run_cmd", title: "run tests", argHash: "h1" }));
    await waitForFrame(setup, (f) => f.includes("scroll-card-40") && f.includes("run tests"));
    const before = setup.captureCharFrame();
    await setup.mockInput.typeText("\x1b[5~");
    await waitForFrame(setup, (f) => f !== before && !f.includes("scroll-card-40"));
    expect(setup.captureCharFrame()).toContain("run tests");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("tool body lines stay indented under the label", async () => {
  const { setup, fake, attached } = await mount({}, 70);
  try {
    fake.push(ev(1, { type: "tool_call", turnId: "t1", itemId: "d1", tool: "read_file", title: "a.txt", args: {} }));
    fake.push(ev(2, { type: "tool_result", turnId: "t1", itemId: "d1", tool: "read_file", status: "ok", summary: "BODYLINE", output: "BODYLINE" }));
    await waitForFrame(setup, (f) => f.includes("BODYLINE"));
    const line = setup.captureCharFrame().split("\n").find((l) => l.includes("BODYLINE")) ?? "";
    expect(line.indexOf("BODYLINE")).toBe("tool: ".length);
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
