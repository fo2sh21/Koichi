import { expect, test } from "bun:test";
import { heldSession, stamp } from "./daemon-held-fixture.ts";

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
