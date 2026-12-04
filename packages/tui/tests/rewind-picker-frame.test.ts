import { expect, test } from "bun:test";
import { lastCall, mount, waitFor, waitForFrame } from "./tui-harness.ts";

test("/rewind with no id opens the timeline overlay with branch groups, cards and restores", async () => {
  const { setup, fake, attached } = await mount(
    {
      "rewind.list": () => ({
        sessionId: "s1",
        checkpoints: [
          { checkpointId: "5", at: "t", label: "turn 2 start", trigger: "PRE_TURN", branchId: 0, card: "card-marker text", verifier: { ok: true, label: "PASS", kind: "x" } },
          { checkpointId: "3", at: "t", label: "write_file b.txt", trigger: "PRE_EXEC", branchId: 1 },
        ],
        branches: [
          { branchId: 0, active: true, costUsd: 0, tokensIn: 0, tokensOut: 0 },
          { branchId: 1, active: false, costUsd: 0.5, tokensIn: 10, tokensOut: 2, prompt: "old-attempt", verdict: { ok: false, label: "FAIL" } },
        ],
        restores: [{ at: "t", checkpointId: "2", mode: "files", fileCount: 1 }],
      }),
      "checkpoints.diff": () => ({ sessionId: "s1", checkpointId: "5", files: [{ path: "a.txt", change: "restore" }], truncated: false }),
    },
    120,
  );
  try {
    await setup.waitForVisualIdle();
    await setup.mockInput.typeText("/rewind");
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("current branch") && f.includes("card-marker text"));
    const frame = setup.captureCharFrame();
    expect(frame).toContain("#5 turn 2 start");
    expect(frame).toContain("abandoned #1");
    expect(frame).toContain("old-attempt");
    expect(frame).toContain("restores");
    expect(lastCall(fake, "prompt")).toBeUndefined();
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("1 file(s): ~a.txt") && f.includes("conversation only"));
    setup.mockInput.pressEscape();
    await waitFor(() => !setup.captureCharFrame().includes("conversation only"));
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
