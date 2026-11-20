import { describe, expect, test } from "bun:test";
import { compile, compilePrefix } from "../src/context/compiler.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

describe("repro: compile drops field:'reasoning' under passBack:'required'", () => {
  test("assistant reasoning recorded under field 'reasoning' is echoed under 'reasoning' when passBack is required", () => {
    const prefix = compilePrefix(defaultRegistry());
    const transcript: TranscriptItem[] = [
      { kind: "user_text", text: "go" },
      {
        kind: "assistant",
        text: "",
        reasoning: [{ field: "reasoning", text: "step by step" }],
        toolCalls: [{ id: "c1", idGenerated: false, name: "read_file", args: { path: "a.txt" } }],
      },
      { kind: "tool_result", toolCallId: "c1", ok: true, content: "alpha" },
    ];

    const compiled = compile(prefix, transcript, { passBack: "required" });
    const msgs = compiled.body.messages as Record<string, unknown>[];
    const assistantMsg = msgs[2]!;
    expect(assistantMsg.reasoning).toBe("step by step");
  });
});
