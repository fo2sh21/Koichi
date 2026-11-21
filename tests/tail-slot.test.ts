import { describe, expect, test } from "bun:test";
import { compile, compilePrefix } from "../src/context/compiler.ts";
import { harnessNote } from "../src/context/markers.ts";
import { canonicalJson } from "../src/core/jcs.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";
import type { DialectProfile } from "../src/providers/profiles.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { todoTool } from "../src/tools/todo.ts";

const registry = createRegistry([todoTool]);

function openaiProfile(): DialectProfile {
  return {
    id: "openai-test",
    baseUrl: "https://api.example/v1",
    defaultModel: "m",
    apiKeyEnv: "X",
    keyRequired: false,
    maxTokensField: "max_tokens",
    wire: "openai",
    streaming: false,
    streamingToolCalls: false,
    passBack: "none",
    includeUsage: false,
    imageInput: false,
  };
}

function anthropicProfile(): DialectProfile {
  return {
    id: "anthropic-test",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "m",
    apiKeyEnv: "X",
    keyRequired: false,
    maxTokensField: "max_tokens",
    wire: "anthropic",
    streaming: false,
    streamingToolCalls: false,
    passBack: "none",
    includeUsage: false,
    imageInput: false,
  };
}

const transcript: TranscriptItem[] = [
  { kind: "user_text", text: "do it" },
  {
    kind: "assistant",
    text: "working",
    reasoning: [],
    toolCalls: [{ id: "t1", idGenerated: false, name: "todo", args: { items: [] } }],
    order: ["text", "tool_use"],
  },
  { kind: "tool_result", toolCallId: "t1", ok: true, content: "{}" },
];

describe("tail slot", () => {
  test("openai wire: prefix and earlier messages are byte-identical with and without a tail", () => {
    const prefix = compilePrefix(registry);
    const base = compile(prefix, transcript, { passBack: "none", profile: openaiProfile() });
    const tailed = compile(prefix, transcript, { passBack: "none", profile: openaiProfile(), tail: "Todo:\n[ ] a" });
    const baseMsgs = base.body.messages as unknown[];
    const tailMsgs = tailed.body.messages as unknown[];
    expect(tailMsgs.length).toBe(baseMsgs.length + 1);
    for (let i = 0; i < baseMsgs.length; i++) {
      expect(canonicalJson(tailMsgs[i])).toBe(canonicalJson(baseMsgs[i]));
    }
    expect(tailMsgs[tailMsgs.length - 1]).toEqual({ role: "user", content: harnessNote("Todo:\n[ ] a") });
  });

  test("anthropic wire: prefix and earlier messages are byte-identical with and without a tail", () => {
    const prefix = compilePrefix(registry);
    const base = compile(prefix, transcript, { passBack: "none", profile: anthropicProfile() });
    const tailed = compile(prefix, transcript, { passBack: "none", profile: anthropicProfile(), tail: "Todo:\n[ ] a" });
    const baseMsgs = base.body.messages as { role: string; content: unknown[] }[];
    const tailMsgs = tailed.body.messages as { role: string; content: unknown[] }[];
    expect(tailMsgs.length).toBe(baseMsgs.length);
    for (let i = 0; i < baseMsgs.length - 1; i++) {
      expect(canonicalJson(tailMsgs[i])).toBe(canonicalJson(baseMsgs[i]));
    }
    const baseLast = baseMsgs[baseMsgs.length - 1]!;
    const tailLast = tailMsgs[tailMsgs.length - 1]!;
    expect(tailLast.role).toBe("user");
    expect(tailLast.content.length).toBe(baseLast.content.length + 1);
    expect(canonicalJson(tailLast.content.slice(0, baseLast.content.length))).toBe(canonicalJson(baseLast.content));
    expect(tailLast.content[tailLast.content.length - 1]).toEqual({ type: "text", text: harnessNote("Todo:\n[ ] a") });
  });

  test("anthropic wire: a tail after a note lands in its own user turn with no cache_control", () => {
    const prefix = compilePrefix(registry);
    const noteTranscript: TranscriptItem[] = [{ kind: "note", text: "stay" }];
    const req = compile(prefix, noteTranscript, { passBack: "none", profile: anthropicProfile(), tail: "Todo:\n[x] b" });
    const msgs = req.body.messages as { role: string; content: { type: string; text: string; cache_control?: unknown }[] }[];
    expect(msgs.length).toBe(1);
    expect(msgs[0]!.role).toBe("user");
    expect(msgs[0]!.content.length).toBe(2);
    const tailBlock = msgs[0]!.content[1]!;
    expect(tailBlock).toEqual({ type: "text", text: harnessNote("Todo:\n[x] b") });
    expect("cache_control" in tailBlock).toBe(false);
  });
});
