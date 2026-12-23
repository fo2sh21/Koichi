import { expect, test } from "bun:test";
import { askChoices } from "../src/asks.ts";

test("a risky call offers the exact repeat but not a session-wide grant", () => {
  const ask = { askId: "a", turnId: "t", kind: "tool" as const, title: "x", argHash: "h", grantable: false, sessionAllowable: true };
  expect(askChoices(ask).map((c) => c.decision)).toEqual(["once", "session", "deny"]);
});
