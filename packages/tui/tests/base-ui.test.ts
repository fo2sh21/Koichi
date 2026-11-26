import { expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import type { Row } from "../src/store.ts";
import { DARK_THEME, LIGHT_THEME, resolveTheme } from "../src/theme.ts";
import { createTranscript } from "../src/views/transcript.ts";
import { ev, mount, waitForFrame } from "./tui-harness.ts";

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
