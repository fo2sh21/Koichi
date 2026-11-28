import { expect, test } from "bun:test";
import { deniedStderrLine } from "../src/runtime/exec/exec.ts";

test("deniedStderrLine prints the denial reason", () => {
  expect(deniedStderrLine({ type: "ask.resolved", decision: "denied", reason: "no way" })).toBe("denied: no way\n");
});

test("deniedStderrLine stays silent without a reason", () => {
  expect(deniedStderrLine({ type: "ask.resolved", decision: "denied" })).toBeNull();
  expect(deniedStderrLine({ type: "ask.resolved", decision: "denied", reason: "" })).toBeNull();
  expect(deniedStderrLine({ type: "ask.resolved", decision: "approved", reason: "x" })).toBeNull();
  expect(deniedStderrLine({ type: "turn.ended", status: "failed" })).toBeNull();
  expect(deniedStderrLine(null)).toBeNull();
});
