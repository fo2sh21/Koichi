import { expect, test } from "bun:test";
import { mount, waitForFrame } from "./tui-harness.ts";

test("/diff says when a file's change is too large to show", async () => {
  const { setup, attached } = await mount({
    "diff.get": () => ({ files: [{ path: "big.txt", status: "modified", added: 0, removed: 0, hunks: [], tooLarge: true }] }),
  });
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("/diff");
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("too large to show here"));
    expect(setup.captureCharFrame()).toContain("big.txt");
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
