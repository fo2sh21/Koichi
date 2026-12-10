import { expect, test } from "bun:test";
import { lastCall, mount, waitForFrame } from "./tui-harness.ts";

test("/rules opens the ledger screen, and confirm goes to the daemon instead of a prompt", async () => {
  let confirmed = false;
  const { setup, fake, attached } = await mount(
    {
      "ledger.list": () => ({
        sessionId: "s1",
        entries: [
          { id: "c1", kind: "rule", text: "never push to main", source: "user_message", seq: 9, turn: 2, ...(confirmed ? { confirmed: true } : {}) },
          { id: "c2", kind: "decision", text: "tokens last 15 minutes", source: "auto_extract", seq: 14 },
        ],
      }),
      "ledger.confirm": () => {
        confirmed = true;
        return { sessionId: "s1", id: "c1", confirmed: true };
      },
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
      return f.includes("pinned rules and decisions") && f.includes("never push to main");
    });
    expect(frame).toContain("from your message · turn 2");
    expect(frame).toContain("picked out at compaction · #14");
    expect(frame).toContain("decisions");
    expect(lastCall(fake, "prompt")).toBeUndefined();
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("back to the list") && f.includes("remove"));
    setup.mockInput.pressEnter();
    await waitForFrame(setup, (f) => f.includes("c1 ✓") && f.includes("confirmed"));
    expect(lastCall(fake, "ledger.confirm")?.params).toEqual({ sessionId: "s1", id: "c1" });
    setup.mockInput.pressEscape();
    await waitForFrame(setup, (f) => !f.includes("pinned rules and decisions"));
  } finally {
    await attached.close();
    await setup.dispose();
  }
});
