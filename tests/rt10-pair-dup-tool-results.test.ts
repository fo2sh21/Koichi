import { expect, test } from "bun:test";
import { pairToolResults, SYNTHETIC_RESULT_TEXT, type TranscriptItem } from "../src/core/transcript.ts";

const call = (id: string, path: string) => ({ id, idGenerated: false, name: "read_file", args: { path } });
const result = (id: string, content: string): TranscriptItem => ({ kind: "tool_result", toolCallId: id, ok: true, content });
const assistant = (ids: string[]): TranscriptItem => ({
  kind: "assistant",
  text: "",
  reasoning: [],
  toolCalls: ids.map((id, n) => call(id, `f${n}.ts`)),
});

test("#425 sibling: pairToolResults pairs duplicate call ids in one assistant row in order", () => {
  const items = [assistant(["dup", "dup"]), result("dup", "FILE_A"), result("dup", "FILE_B")];
  const paired = pairToolResults(items);
  expect(paired.droppedOrphans).toBe(0);
  expect(paired.synthesized).toEqual([]);
  expect(paired.items.filter((i) => i.kind === "tool_result").map((i) => i.content)).toEqual(["FILE_A", "FILE_B"]);
});

test("pairToolResults gives queued results to duplicate calls in call order", () => {
  const items = [
    assistant(["x", "dup", "dup", "y"]),
    result("y", "Y"),
    result("dup", "DUP_FIRST_SEEN"),
    result("x", "X"),
    result("dup", "DUP_SECOND_SEEN"),
  ];
  const paired = pairToolResults(items);
  expect(paired.droppedOrphans).toBe(0);
  expect(paired.synthesized).toEqual([]);
  expect(paired.items.filter((i) => i.kind === "tool_result").map((i) => i.content)).toEqual([
    "X",
    "DUP_FIRST_SEEN",
    "DUP_SECOND_SEEN",
    "Y",
  ]);
});

test("pairToolResults drops extra duplicate results as orphans", () => {
  const items = [assistant(["dup", "dup"]), result("dup", "A"), result("dup", "B"), result("dup", "EXTRA")];
  const paired = pairToolResults(items);
  expect(paired.droppedOrphans).toBe(1);
  expect(paired.synthesized).toEqual([]);
  expect(paired.items.filter((i) => i.kind === "tool_result").map((i) => i.content)).toEqual(["A", "B"]);
});

test("pairToolResults synthesizes missing duplicate calls and drops unknown ids", () => {
  const items = [assistant(["dup", "dup"]), result("dup", "A"), result("other", "ORPHAN")];
  const paired = pairToolResults(items);
  expect(paired.droppedOrphans).toBe(1);
  expect(paired.synthesized).toEqual(["dup"]);
  expect(paired.items.filter((i) => i.kind === "tool_result").map((i) => i.content)).toEqual(["A", SYNTHETIC_RESULT_TEXT]);
});

test("pairToolResults leaves unique-id pairing unchanged", () => {
  const items = [assistant(["a", "b"]), result("b", "B"), result("a", "A")];
  const paired = pairToolResults(items);
  expect(paired.droppedOrphans).toBe(0);
  expect(paired.synthesized).toEqual([]);
  expect(paired.items.filter((i) => i.kind === "tool_result").map((i) => i.toolCallId)).toEqual(["a", "b"]);
  expect(paired.items.filter((i) => i.kind === "tool_result").map((i) => i.content)).toEqual(["A", "B"]);
});
