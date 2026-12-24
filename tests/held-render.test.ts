import { expect, test } from "bun:test";
import { join } from "node:path";
import { renderMarkdown } from "../src/daemon/sessions/export-render.ts";
import { heldSession, stamp } from "./daemon-held-fixture.ts";

test("an export says what was held and how it was answered", () => {
  const held = { type: "action.held", heldId: "h1", turnId: "t1", itemId: "1", tool: "run_cmd", title: "Run x", argHash: "a", reason: "needs a person", humanOnly: true } as const;
  expect(renderMarkdown(held)).toBe("- held for a person: Run x (needs a person)");
  const answered = { type: "held.answered", heldId: "h1", decision: "no", by: { clientId: "c", kind: "human" }, reason: "not now" } as const;
  expect(renderMarkdown(answered)).toBe("- held call h1 answered: no: not now");
});

test("the list carries the whole command, not just its first line", async () => {
  const s = await heldSession([[stamp("a.txt", "one\nSet-Content b.txt two")], []]);
  try {
    await s.turn("go");
    const [call] = await s.held();
    expect(call!["detail"]).toMatch(/^command:\npowershell .*-Value one\nSet-Content b\.txt two/);
  } finally {
    await s.close();
  }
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

test("a large held write shows the text that will be written, not its hash", async () => {
  const s = await heldSession([[]]);
  try {
    const content = `first line\n${"x".repeat(80_000)}\nlast line`;
    s.turns.splice(0, 1, [{ name: "write_file", args: { path: join(s.base, "big.txt"), content } }], []);
    await s.turn("go");
    const [call] = await s.held();
    expect(call!["detail"]).toContain(content);
  } finally {
    await s.close();
  }
});
