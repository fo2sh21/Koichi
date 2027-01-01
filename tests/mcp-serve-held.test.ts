import { describe, expect, test } from "bun:test";
import type { HeldAction } from "../src/protocol/held.ts";
import { heldRunState } from "../src/runtime/mcp-serve/held.ts";

function action(state: HeldAction["state"]): HeldAction {
  return {
    heldId: "h1",
    turnId: "t1",
    itemId: "1",
    tool: "run_cmd",
    title: "Run ls",
    argHash: "hash",
    reason: "",
    humanOnly: true,
    detail: "{}",
    state,
  };
}

describe("heldRunState", () => {
  test("an open question wins over an approved or running held action", () => {
    expect(heldRunState("needs_answer", [action("approved")])).toBe("needs_answer");
    expect(heldRunState("needs_answer", [action("running")])).toBe("needs_answer");
    expect(heldRunState("needs_answer", [action("waiting")])).toBe("needs_answer");
    expect(heldRunState("needs_answer", [])).toBe("needs_answer");
  });

  test("a held action in flight or waiting sets the state when no question is open", () => {
    expect(heldRunState("finished", [action("approved")])).toBe("running");
    expect(heldRunState("finished", [action("running")])).toBe("running");
    expect(heldRunState("finished", [action("waiting")])).toBe("needs_answer");
    expect(heldRunState("running", [action("waiting")])).toBe("running");
    expect(heldRunState("failed", [])).toBe("failed");
    expect(heldRunState("running", [])).toBe("running");
    expect(heldRunState("idle", [])).toBe("idle");
  });
});
