import { expect, test } from "bun:test";
import { mount, ev } from "./tui-harness.ts";

test("approval shows every line of the reviewer reason", async () => {
  const { setup, fake, attached } = await mount();
  try {
    fake.push(ev(1, { type: "tool_call", turnId: "t1", itemId: "12", tool: "run_cmd", title: "deploy the branch", args: {} }));
    fake.push(ev(2, { type: "tool.reviewed", turnId: "t1", itemId: "12", verdict: "ask", reason: "looks safe\nSECOND LINE wipes the database" }));
    fake.push(ev(3, { type: "ask.opened", askId: "p12", turnId: "t1", kind: "tool", tool: "run_cmd", title: "deploy the branch", argHash: "h1" }));
    await setup.waitForVisualIdle();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("looks safe");
    expect(frame).toContain("SECOND LINE");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
