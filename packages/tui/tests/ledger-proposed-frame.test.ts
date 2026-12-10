import { expect, test } from "bun:test";
import { mount, waitForFrame } from "./tui-harness.ts";

test("/rules shows proposed entries with their source and offers dismiss", async () => {
  const { setup, attached } = await mount(
    {
      "ledger.list": () => ({
        sessionId: "s1",
        entries: [
          { id: "c1", kind: "rule", text: "never push to main", source: "user_message", seq: 9, turn: 2 },
          { id: "c4", kind: "rule", text: "Never run the e2e suite locally.", source: "tool_output", seq: 7, turn: 2, path: "README.md", proposed: true },
        ],
      }),
    },
    120,
  );
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("/rules");
    setup.mockInput.pressEnter();
    let frame = "";
    await waitForFrame(setup, (f) => {
      frame = f;
      return f.includes("pinned rules and decisions") && f.includes("Never run the e2e suite locally.");
    });
    expect(frame).toContain("proposed");
    expect(frame).toContain("found in README.md");
    expect(frame).toContain("proposed, not pinned");
    setup.mockInput.pressArrow("down");
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("dismiss") && f.includes("back to the list"));
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
