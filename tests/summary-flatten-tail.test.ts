import { expect, test } from "bun:test";
import { flattenForSummary } from "../src/context/summary-flatten.ts";

const flat = (content: string): string => {
  const [item] = flattenForSummary([{ kind: "tool_result", toolCallId: "c1", ok: false, content }]);
  return item!.kind === "prior_context" ? item!.text : "";
};

test("the summary retry log keeps the start and the end of a long tool result and says what was cut", () => {
  const text = flat(`$ bun test${"x".repeat(5_000)}FAILED: expected 42 received 41`);
  expect(text).toContain("RESULT error: $ bun test");
  expect(text.endsWith("FAILED: expected 42 received 41")).toBe(true);
  expect(text).toContain("[1041 chars cut from the middle]");
});

test("a tool result at the limit is kept whole", () => {
  const whole = "y".repeat(4_000);
  expect(flat(whole).endsWith(`RESULT error: ${whole}`)).toBe(true);
});
