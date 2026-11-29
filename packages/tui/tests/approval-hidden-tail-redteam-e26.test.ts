import { expect, test } from "bun:test";
import { lastCall, mount, ev, waitFor } from "./tui-harness.ts";

test("approval refuses allow until the long reviewer reason is viewed", async () => {
  const { setup, fake, attached } = await mount();
  try {
    const reason = ["l1 ok", "l2 ok", "l3 ok", "l4 ok", "l5 ok", "l6 ok", "l7 ok", "l8 ok", "l9 ok", "L10 WIPES THE DATABASE"].join("\n");
    fake.push(ev(1, { type: "tool_call", turnId: "t1", itemId: "12", tool: "run_cmd", title: "deploy", args: {} }));
    fake.push(ev(2, { type: "tool.reviewed", turnId: "t1", itemId: "12", verdict: "ask", reason }));
    fake.push(ev(3, { type: "ask.opened", askId: "p12", turnId: "t1", kind: "tool", tool: "run_cmd", title: "deploy", argHash: "h1" }));
    await setup.waitForVisualIdle();
    setup.mockInput.pressKey("1");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(lastCall(fake, "approvals.respond")).toBeUndefined();
    const before = setup.captureCharFrame();
    expect(before).toContain("truncated");
    expect(before).not.toContain("L10 WIPES THE DATABASE");
    setup.mockInput.pressKey("v");
    await setup.waitForVisualIdle();
    expect(setup.captureCharFrame()).toContain("L10 WIPES THE DATABASE");
    setup.mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await setup.waitForVisualIdle();
    setup.mockInput.pressKey("1");
    await waitFor(() => lastCall(fake, "approvals.respond") !== undefined);
    expect(lastCall(fake, "approvals.respond")!.params).toEqual({ sessionId: "s1", askId: "p12", argHash: "h1", decision: "once" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("approval refuses allow until the long diff preview is viewed", async () => {
  const { setup, fake, attached } = await mount();
  try {
    const body = Array.from({ length: 30 }, (_, i) => `+line ${i + 1} added`).join("\n") + "\n+L31 WIPES THE DATABASE";
    const diff = `--- a\n+++ b\n@@\n-old\n${body}\n`;
    fake.push(ev(1, { type: "tool_call", turnId: "t1", itemId: "13", tool: "run_cmd", title: "deploy", args: {} }));
    fake.push(ev(2, { type: "tool.reviewed", turnId: "t1", itemId: "13", verdict: "ask", reason: "check the diff" }));
    fake.push(ev(3, { type: "ask.opened", askId: "p13", turnId: "t1", kind: "tool", tool: "run_cmd", title: "deploy", argHash: "h1", diffPreview: diff }));
    await setup.waitForVisualIdle();
    setup.mockInput.pressKey("1");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(lastCall(fake, "approvals.respond")).toBeUndefined();
    const before = setup.captureCharFrame();
    expect(before).toContain("diff truncated");
    expect(before).not.toContain("L31 WIPES THE DATABASE");
    setup.mockInput.pressKey("v");
    await setup.waitForVisualIdle();
    for (let i = 0; i < 20; i++) setup.mockInput.pressKey("j");
    await setup.waitForVisualIdle();
    expect(setup.captureCharFrame()).toContain("L31 WIPES THE DATABASE");
    setup.mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await setup.waitForVisualIdle();
    setup.mockInput.pressKey("1");
    await waitFor(() => lastCall(fake, "approvals.respond") !== undefined);
    expect(lastCall(fake, "approvals.respond")!.params).toEqual({ sessionId: "s1", askId: "p13", argHash: "h1", decision: "once" });
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
