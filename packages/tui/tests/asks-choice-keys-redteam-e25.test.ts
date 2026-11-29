import { expect, test } from "bun:test";
import { lastCall, mount, ev } from "./tui-harness.ts";

const toolAsk = {
  type: "ask.opened",
  askId: "a1",
  turnId: "t1",
  kind: "tool",
  tool: "run_cmd",
  title: "rm -rf /tmp/work",
  argHash: "h1",
};

test("single y keystroke does not approve a just-appeared tool ask", async () => {
  const { setup, fake, attached } = await mount();
  try {
    await setup.mockInput.typeText("yes please");
    fake.push(ev(1, toolAsk));
    await setup.waitForVisualIdle();
    setup.mockInput.pressKey("y");
    await new Promise((r) => setTimeout(r, 300));
    expect(lastCall(fake, "approvals.respond")).toBeUndefined();
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("single digit does not approve a just-appeared tool ask", async () => {
  const { setup, fake, attached } = await mount();
  try {
    await setup.mockInput.typeText("option 1");
    fake.push(ev(1, toolAsk));
    await setup.waitForVisualIdle();
    setup.mockInput.pressKey("1");
    await new Promise((r) => setTimeout(r, 300));
    expect(lastCall(fake, "approvals.respond")).toBeUndefined();
  } finally {
    await attached.close();
    await setup.dispose();
  }
});

test("single y does not accept a verification ask", async () => {
  const { setup, fake, attached } = await mount();
  try {
    fake.push(ev(1, {
      type: "ask.opened",
      askId: "v1",
      turnId: "t1",
      kind: "verification",
      title: "unverified output",
      argHash: "h9",
    }));
    await setup.waitForVisualIdle();
    setup.mockInput.pressKey("y");
    await new Promise((r) => setTimeout(r, 300));
    expect(lastCall(fake, "approvals.respond")).toBeUndefined();
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
