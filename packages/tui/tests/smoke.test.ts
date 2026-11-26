import { expect, test } from "bun:test";
import { TextRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";

test("opentui test renderer draws text", async () => {
  const { renderer, waitForVisualIdle, captureCharFrame, dispose } = await createTestRenderer({ width: 20, height: 3 });
  renderer.root.add(new TextRenderable(renderer, { content: "koichi" }));
  await waitForVisualIdle();
  expect(captureCharFrame()).toContain("koichi");
  dispose();
});
