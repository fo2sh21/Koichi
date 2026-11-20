import { describe, expect, test } from "bun:test";
import { compile, compilePrefix } from "../src/context/compiler.ts";
import { scrubTranscriptItem, type TranscriptItem } from "../src/core/transcript.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

describe("rt2: dropped field:'reasoning' under passBack:'required'", () => {
  test("a dropped field:'reasoning' block still emits the placeholder under msg.reasoning when passBack is required", () => {
    const prefix = compilePrefix(defaultRegistry());
    const val = ["sk", "ant", "x".repeat(20)].join("-");
    const rawAssistant: TranscriptItem = {
      kind: "assistant",
      text: "",
      reasoning: [{ field: "reasoning", text: `found ${val} in config` }],
      toolCalls: [{ id: "c1", idGenerated: false, name: "read_file", args: { path: "a.txt" } }],
    };
    const scrubbedAssistant = scrubTranscriptItem(rawAssistant).item;
    const transcript: TranscriptItem[] = [
      { kind: "user_text", text: "go" },
      scrubbedAssistant,
      { kind: "tool_result", toolCallId: "c1", ok: true, content: "alpha" },
    ];

    const compiled = compile(prefix, transcript, { passBack: "required" });
    const msgs = compiled.body.messages as Record<string, unknown>[];
    const assistantMsg = msgs[2]!;
    expect(typeof assistantMsg.reasoning).toBe("string");
    expect(assistantMsg.reasoning).toBe("[reasoning removed: it contained a secret]");
  });

  test("assistant turn with dropped AKIA value in field 'reasoning' still emits a reasoning placeholder under passBack 'required'", () => {
    const prefix = compilePrefix(defaultRegistry());
    const val = ["AKIA", "0".repeat(16)].join("");
    const scrubbedAssistant = scrubTranscriptItem({
      kind: "assistant",
      text: "checking file",
      reasoning: [{ field: "reasoning", text: `found ${val} in config` }],
      toolCalls: [{ id: "c1", idGenerated: false, name: "read_file", args: { path: "a.txt" } }],
    }).item;

    const transcript: TranscriptItem[] = [
      { kind: "user_text", text: "go" },
      scrubbedAssistant,
      { kind: "tool_result", toolCallId: "c1", ok: true, content: "ok" },
    ];

    const compiled = compile(prefix, transcript, { passBack: "required" });
    const msgs = compiled.body.messages as Record<string, unknown>[];
    const assistantMsg = msgs[2]!;
    expect(assistantMsg.role).toBe("assistant");
    expect(typeof assistantMsg.reasoning).toBe("string");
    expect(assistantMsg.reasoning).toBe("[reasoning removed: it contained a secret]");
  });
});
