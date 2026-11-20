import { describe, expect, test } from "bun:test";
import { compilePrefix } from "../src/context/compiler.ts";
import { compileAnthropic } from "../src/context/compile-anthropic.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { ANTHROPIC } from "../src/providers/profiles.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const prefix = compilePrefix(defaultRegistry());

describe("compileAnthropic leading-run thinking omission", () => {
  test("an assistant turn with unsigned thinking after a signed thinking turn strips earlier thinking to maintain leading-run omission", () => {
    const transcript: TranscriptItem[] = [
      { kind: "user_text", text: "go" },
      {
        kind: "assistant",
        text: "step 0",
        reasoning: [{ field: "thinking", text: "t0", opaque: { signature: "sig0" } }],
        toolCalls: [{ id: "c0", idGenerated: false, name: "read_file", args: { path: "a" } }],
      },
      { kind: "tool_result", toolCallId: "c0", ok: true, content: "res0" },
      {
        kind: "assistant",
        text: "step 1",
        reasoning: [{ field: "thinking", text: "truncated thinking without signature" }],
        toolCalls: [{ id: "c1", idGenerated: false, name: "read_file", args: { path: "b" } }],
      },
      { kind: "tool_result", toolCallId: "c1", ok: true, content: "res1" },
    ];

    const req = compileAnthropic(prefix, transcript, { passBack: "omit-as-run", profile: ANTHROPIC });
    const msgs = req.body.messages as { role: string; content: { type: string }[] }[];
    const assistantMsgs = msgs.filter((m) => m.role === "assistant");
    expect(assistantMsgs).toHaveLength(2);
    let sawThinking = false;
    for (const m of assistantMsgs) {
      const hasThinking = m.content.some((b) => b.type === "thinking" || b.type === "redacted_thinking");
      if (hasThinking) sawThinking = true;
      else expect(sawThinking).toBe(false);
    }
  });

  test("an assistant turn with reasoning: [] and text: '' does not materialize a new [no visible reply] message when stripThinkingBefore covers it", () => {
    const emptyTurn: TranscriptItem = {
      kind: "assistant",
      text: "",
      reasoning: [],
      toolCalls: [],
    };
    const transcript: TranscriptItem[] = [
      { kind: "user_text", text: "go" },
      emptyTurn,
      {
        kind: "assistant",
        text: "done",
        reasoning: [],
        toolCalls: [],
      },
    ];

    const beforeRewrite = compileAnthropic(prefix, transcript, { passBack: "omit-as-run", profile: ANTHROPIC });
    const afterRewrite = compileAnthropic(prefix, transcript, {
      passBack: "omit-as-run",
      profile: ANTHROPIC,
      stripThinkingBefore: 3,
    });

    expect((afterRewrite.body.messages as unknown[]).length).toBe((beforeRewrite.body.messages as unknown[]).length);
  });
});
