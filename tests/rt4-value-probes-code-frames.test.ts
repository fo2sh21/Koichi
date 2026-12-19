// Lane B, finding B4. Every "value" probe in the 13 gist compactions (65 probes, 11 distinct) came from
// bun's source-code frames of failing tests (added=2, removed=0, bytesRead=5, keepTurns=2, minChars=500),
// expect() diffs, or the harness's own spill banner (spilled=8000); none was a task value. They are
// attached as "Value printed once" bullets and never pass on the first summary (65/65 missed).
import { expect, test } from "bun:test";
import { deriveProbes } from "../src/context/probe-gate.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";

const output = [
  "bun test v1.4.4 (38afee6c8)",
  "",
  "tests\\edit-counts.test.ts:",
  "17 |   test(\"counts added and removed lines\", () => {",
  "18 |     expect(lineCounts(\"\", \"a\\nb\\n\")).toEqual({ added: 2, removed: 0 });",
  "                                          ^",
  "error: expect(received).toEqual(expected)",
  "(fail) lineCounts > counts added and removed lines [1.17ms]",
  "",
  " 2 pass",
  " 1 fail",
].join("\n");

const items: TranscriptItem[] = [
  { kind: "user_text", text: "fix line counts" },
  { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id: "c1", name: "run_cmd", args: { command: "bun test tests/edit-counts.test.ts" }, idGenerated: false }] },
  { kind: "tool_result", toolCallId: "c1", ok: true, content: JSON.stringify({ exitCode: 1, output }) },
];

test("literals inside a printed source-code frame are not probed as values the run printed", () => {
  const values = deriveProbes(items).filter((p) => p.name === "value").map((p) => p.value);
  expect(values).toEqual([]);
});
