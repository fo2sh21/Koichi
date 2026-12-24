import { expect, test } from "bun:test";
import { renderMarkdown } from "../src/daemon/sessions/export-render.ts";
import { heldSession, stamp } from "./daemon-held-fixture.ts";

test("an export says what was held and how it was answered", () => {
  const held = { type: "action.held", heldId: "h1", turnId: "t1", itemId: "1", tool: "run_cmd", title: "Run x", argHash: "a", reason: "needs a person", humanOnly: true } as const;
  expect(renderMarkdown(held)).toBe("- held for a person: Run x (needs a person)");
  const answered = { type: "held.answered", heldId: "h1", decision: "no", by: { clientId: "c", kind: "human" }, reason: "not now" } as const;
  expect(renderMarkdown(answered)).toBe("- held call h1 answered: no: not now");
});

test("a turn that carried out an approved command does not end as failed", async () => {
  const s = await heldSession([[stamp("a.txt")], []]);
  try {
    await s.turn("go");
    const [call] = await s.held();
    expect(await s.answer(call!, "yes")).toBe("accepted");
    const [ended] = (await s.until((i) => i["type"] === "turn.ended")).slice(-1);
    expect(ended!["status"]).toBe("succeeded");
  } finally {
    await s.close();
  }
});
