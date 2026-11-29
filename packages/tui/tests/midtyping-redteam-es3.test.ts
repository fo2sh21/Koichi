import { expect, test } from "bun:test";
import { lastCall, mount, ev } from "./tui-harness.ts";

test("enter typed for the editor does not approve a just-appeared tool ask", async () => {
  const { setup, fake, attached } = await mount();
  try {
    await setup.mockInput.typeText("summarize the change");
    fake.push(ev(1, {
      type: "ask.opened",
      askId: "a1",
      turnId: "t1",
      kind: "tool",
      tool: "run_cmd",
      title: "rm -rf /tmp/work",
      argHash: "h1",
    }));
    await setup.waitForVisualIdle();
    setup.mockInput.pressEnter();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(lastCall(fake, "approvals.respond")).toBeUndefined();
    expect(lastCall(fake, "prompt")).toBeUndefined();
    expect(lastCall(fake, "turn.steer")).toBeUndefined();
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
