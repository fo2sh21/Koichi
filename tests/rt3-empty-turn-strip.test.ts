import { describe, expect, test } from "bun:test";
import { compilePrefix } from "../src/context/compiler.ts";
import { compileAnthropic } from "../src/context/compile-anthropic.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { ANTHROPIC } from "../src/providers/profiles.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const prefix = compilePrefix(defaultRegistry());

describe("R3-A1: strip coverage must not materialize messages for content-empty assistant turns", () => {
  test("an assistant turn with reasoning: [] and text: '' stays omitted when stripThinkingBefore covers it", () => {
    const transcript: TranscriptItem[] = [
      { kind: "user_text", text: "go" },
      { kind: "assistant", text: "", reasoning: [], toolCalls: [] },
      { kind: "assistant", text: "done", reasoning: [], toolCalls: [] },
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
