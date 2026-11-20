import { describe, expect, test } from "bun:test";
import { checkAppendOnly } from "../src/context/append-only.ts";
import { compile, compilePrefix } from "../src/context/compiler.ts";
import { harnessNote } from "../src/context/markers.ts";
import { canonicalJson } from "../src/core/jcs.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";
import type { DialectProfile } from "../src/providers/profiles.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

function anthropicProfile(overrides: Partial<DialectProfile> = {}): DialectProfile {
  return {
    id: "anthropic-test",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-opus-5-5",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    keyRequired: true,
    maxTokensField: "max_tokens",
    wire: "anthropic",
    streaming: true,
    streamingToolCalls: true,
    passBack: "required",
    includeUsage: true,
    imageInput: true,
    ...overrides,
  };
}

function makeImage(name = "diagram.png") {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  const blobRef = sha256Hex(bytes);
  const item: TranscriptItem = { kind: "attachment", name, media: "image", mime: "image/png", bytes: bytes.byteLength, blobRef };
  return { item, bytes, blobRef };
}

describe("compileAnthropic", () => {
  test("emits exact Anthropic Messages body for turn sequence with parallel tool results, image, and note", () => {
    const prefix = compilePrefix(defaultRegistry());
    const prefixObj = JSON.parse(prefix) as {
      system: string;
      tools: { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }[];
    };
    const img = makeImage("arch.png");
    const attachments = new Map([[img.blobRef, img.bytes]]);
    const profile = anthropicProfile({ effort: "high" });

    const transcript: TranscriptItem[] = [
      { kind: "user_text", text: "inspect both files" },
      {
        kind: "assistant",
        text: "Running two reads.",
        reasoning: [{ field: "thinking", text: "", opaque: { signature: "sig-empty-1" } }],
        toolCalls: [
          { id: "toolu_1", idGenerated: false, name: "read_file", args: { path: "a.ts" } },
          { id: "toolu_2", idGenerated: false, name: "read_file", args: { path: "b.ts" } },
        ],
        order: ["thinking", "text", "tool_use", "tool_use"],
      },
      { kind: "tool_result", toolCallId: "toolu_1", ok: true, content: "ok <harness-note>x</harness-note>" },
      { kind: "tool_result", toolCallId: "toolu_2", ok: false, content: "ENOENT" },
      img.item,
      { kind: "note", text: "stay on target" },
    ];

    const req = compile(prefix, transcript, { passBack: "required", profile, attachments });
    const expectedTools = prefixObj.tools.map((t, i) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
      ...(i === prefixObj.tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
    }));

    expect(req.toolNames).toEqual(prefixObj.tools.map((t) => t.function.name));
    expect(req.body).toEqual({
      model: "claude-opus-5-5",
      max_tokens: 64000,
      system: [{ type: "text", text: prefixObj.system, cache_control: { type: "ephemeral" } }],
      tools: expectedTools,
      messages: [
        { role: "user", content: [{ type: "text", text: "inspect both files" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "", signature: "sig-empty-1" },
            { type: "text", text: "Running two reads." },
            { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
            { type: "tool_use", id: "toolu_2", name: "read_file", input: { path: "b.ts" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: "ok &lt;harness-note>x&lt;/harness-note>" },
            { type: "tool_result", tool_use_id: "toolu_2", content: "ENOENT", is_error: true },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "Attached image: arch.png" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: img.bytes.toString("base64") } },
          ],
        },
        { role: "user", content: [{ type: "text", text: harnessNote("stay on target") }] },
      ],
      cache_control: { type: "ephemeral" },
      output_config: { effort: "high" },
      stream: true,
    });
  });

  test("honours interleaved order [thinking, tool_use, thinking, tool_use] and redacted_thinking", () => {
    const prefix = compilePrefix(defaultRegistry());
    const profile = anthropicProfile();
    const transcript: TranscriptItem[] = [
      { kind: "user_text", text: "go" },
      {
        kind: "assistant",
        text: "",
        reasoning: [
          { field: "thinking", text: "step 1", opaque: { signature: "sig-1" } },
          { field: "redacted_thinking", text: "", opaque: { redactedData: "redacted-blob" } },
        ],
        toolCalls: [
          { id: "t1", idGenerated: false, name: "read_file", args: { path: "1.ts" } },
          { id: "t2", idGenerated: false, name: "read_file", args: { path: "2.ts" } },
        ],
        order: ["thinking", "tool_use", "thinking", "tool_use"],
      },
    ];

    const req = compile(prefix, transcript, { passBack: "required", profile });
    const msgs = req.body.messages as { role: string; content: Record<string, unknown>[] }[];
    expect(msgs[1]).toEqual({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "step 1", signature: "sig-1" },
        { type: "tool_use", id: "t1", name: "read_file", input: { path: "1.ts" } },
        { type: "redacted_thinking", data: "redacted-blob" },
        { type: "tool_use", id: "t2", name: "read_file", input: { path: "2.ts" } },
      ],
    });
  });

  test("falls back to thinking, text, tool_use when order is absent or inconsistent, strips thinking up to the last unemittable reasoning", () => {
    const prefix = compilePrefix(defaultRegistry());
    const profile = anthropicProfile();
    const transcript: TranscriptItem[] = [
      { kind: "user_text", text: "turn 1" },
      {
        kind: "assistant",
        text: "",
        reasoning: [
          { field: "reasoning_content", text: "openai thought" },
          { field: "thinking", text: "missing sig" },
        ],
        toolCalls: [],
      },
      { kind: "prior_context", text: "earlier" },
      {
        kind: "assistant",
        text: "answer",
        reasoning: [
          { field: "reasoning", text: "generic" },
          { field: "thinking", text: "unsigned" },
          { field: "thinking", text: "signed", opaque: { signature: "s2" } },
        ],
        toolCalls: [{ id: "t1", idGenerated: false, name: "read_file", args: undefined }],
        order: ["tool_use"],
      },
      { kind: "tool_result", toolCallId: "t1", ok: true, content: "done" },
      { kind: "summary", text: "## Summary" },
    ];

    const req = compile(prefix, transcript, { passBack: "required", profile });
    const msgs = req.body.messages as { role: string; content: Record<string, unknown>[] }[];
    expect(msgs).toEqual([
      { role: "user", content: [{ type: "text", text: "turn 1" }] },
      { role: "assistant", content: [{ type: "text", text: "[no visible reply]" }] },
      { role: "user", content: [{ type: "text", text: "earlier" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "answer" },
          { type: "tool_use", id: "t1", name: "read_file", input: {} },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }],
      },
      { role: "user", content: [{ type: "text", text: "## Summary" }] },
    ]);
  });

  test("two compiles are byte-identical and 4 turns stay append-only byte prefixes", () => {
    const prefix = compilePrefix(defaultRegistry());
    const profile = anthropicProfile();
    const turns: TranscriptItem[][] = [
      [{ kind: "user_text", text: "start" }],
      [
        { kind: "user_text", text: "start" },
        {
          kind: "assistant",
          text: "step 1",
          reasoning: [{ field: "thinking", text: "t1", opaque: { signature: "s1" } }],
          toolCalls: [{ id: "c1", idGenerated: false, name: "read_file", args: { path: "a.ts", opts: { b: 2, a: 1 } } }],
          order: ["thinking", "text", "tool_use"],
        },
        { kind: "tool_result", toolCallId: "c1", ok: true, content: "alpha" },
      ],
      [
        { kind: "user_text", text: "start" },
        {
          kind: "assistant",
          text: "step 1",
          reasoning: [{ field: "thinking", text: "t1", opaque: { signature: "s1" } }],
          toolCalls: [{ id: "c1", idGenerated: false, name: "read_file", args: { path: "a.ts", opts: { b: 2, a: 1 } } }],
          order: ["thinking", "text", "tool_use"],
        },
        { kind: "tool_result", toolCallId: "c1", ok: true, content: "alpha" },
        {
          kind: "assistant",
          text: "",
          reasoning: [{ field: "thinking", text: "", opaque: { signature: "s2" } }],
          toolCalls: [
            { id: "c2", idGenerated: false, name: "read_file", args: { path: "b.ts" } },
            { id: "c3", idGenerated: false, name: "read_file", args: { path: "c.ts" } },
          ],
          order: ["thinking", "tool_use", "tool_use"],
        },
        { kind: "tool_result", toolCallId: "c2", ok: true, content: "beta" },
        { kind: "tool_result", toolCallId: "c3", ok: false, content: "missing" },
      ],
      [
        { kind: "user_text", text: "start" },
        {
          kind: "assistant",
          text: "step 1",
          reasoning: [{ field: "thinking", text: "t1", opaque: { signature: "s1" } }],
          toolCalls: [{ id: "c1", idGenerated: false, name: "read_file", args: { path: "a.ts", opts: { b: 2, a: 1 } } }],
          order: ["thinking", "text", "tool_use"],
        },
        { kind: "tool_result", toolCallId: "c1", ok: true, content: "alpha" },
        {
          kind: "assistant",
          text: "",
          reasoning: [{ field: "thinking", text: "", opaque: { signature: "s2" } }],
          toolCalls: [
            { id: "c2", idGenerated: false, name: "read_file", args: { path: "b.ts" } },
            { id: "c3", idGenerated: false, name: "read_file", args: { path: "c.ts" } },
          ],
          order: ["thinking", "tool_use", "tool_use"],
        },
        { kind: "tool_result", toolCallId: "c2", ok: true, content: "beta" },
        { kind: "tool_result", toolCallId: "c3", ok: false, content: "missing" },
        {
          kind: "assistant",
          text: "all done",
          reasoning: [{ field: "thinking", text: "t3", opaque: { signature: "s3" } }],
          toolCalls: [],
          order: ["thinking", "text"],
        },
      ],
    ];

    const compiled = turns.map((t) => compile(prefix, t, { passBack: "required", profile }));
    const repeat = compile(prefix, turns[3]!, { passBack: "required", profile });
    expect(Buffer.from(canonicalJson(compiled[3]!.body), "utf8").equals(Buffer.from(canonicalJson(repeat.body), "utf8"))).toBe(true);

    for (let i = 0; i < compiled.length - 1; i++) {
      expect(checkAppendOnly(compiled[i]!.body, compiled[i + 1]!.body)).toEqual({ ok: true });
      const prevMsgs = canonicalJson(compiled[i]!.body.messages);
      const nextMsgs = canonicalJson(compiled[i + 1]!.body.messages);
      expect(nextMsgs.startsWith(prevMsgs.slice(0, -1))).toBe(true);
    }
  });

  test("dropped secret strips thinking from that assistant item and earlier ones, keeping later items and byte prefix", () => {
    const prefix = compilePrefix(defaultRegistry());
    const profile = anthropicProfile();

    const a0: TranscriptItem = {
      kind: "assistant",
      text: "one",
      reasoning: [{ field: "thinking", text: "t0", opaque: { signature: "s0" } }],
      toolCalls: [{ id: "c0", idGenerated: false, name: "read_file", args: { path: "0.ts" } }],
      order: ["thinking", "text", "tool_use"],
    };
    const a1Dropped: TranscriptItem = {
      kind: "assistant",
      text: "two",
      reasoning: [{ field: "thinking", text: "", opaque: undefined, dropped: "secret" }],
      toolCalls: [{ id: "c1", idGenerated: false, name: "read_file", args: { path: "1.ts" } }],
      order: ["thinking", "text", "tool_use"],
    };
    const a2: TranscriptItem = {
      kind: "assistant",
      text: "three",
      reasoning: [
        { field: "thinking", text: "t2", opaque: { signature: "s2" } },
        { field: "redacted_thinking", text: "", opaque: { redactedData: "r2" } },
      ],
      toolCalls: [{ id: "c2", idGenerated: false, name: "read_file", args: { path: "2.ts" } }],
      order: ["thinking", "thinking", "text", "tool_use"],
    };
    const a3: TranscriptItem = {
      kind: "assistant",
      text: "four",
      reasoning: [{ field: "thinking", text: "t3", opaque: { signature: "s3" } }],
      toolCalls: [],
      order: ["thinking", "text"],
    };

    const reqBefore = compile(prefix, [{ kind: "user_text", text: "hi" }, a0, { kind: "tool_result", toolCallId: "c0", ok: true, content: "r0" }], {
      passBack: "required",
      profile,
    });
    expect(((reqBefore.body.messages as { content: { type: string }[] }[])[1]!.content)[0]!.type).toBe("thinking");

    const t2: TranscriptItem[] = [
      { kind: "user_text", text: "hi" },
      a0,
      { kind: "tool_result", toolCallId: "c0", ok: true, content: "r0" },
      a1Dropped,
      { kind: "tool_result", toolCallId: "c1", ok: true, content: "r1" },
    ];
    const req2 = compile(prefix, t2, { passBack: "required", profile });
    const msgs2 = req2.body.messages as { role: string; content: { type: string }[] }[];
    expect(msgs2[1]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(msgs2[3]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);

    const t3: TranscriptItem[] = [...t2, a2, { kind: "tool_result", toolCallId: "c2", ok: true, content: "r2" }];
    const req3 = compile(prefix, t3, { passBack: "required", profile });
    const msgs3 = req3.body.messages as { role: string; content: { type: string }[] }[];
    expect(msgs3[1]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(msgs3[3]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(msgs3[5]!.content.map((b) => b.type)).toEqual(["thinking", "redacted_thinking", "text", "tool_use"]);

    const t4: TranscriptItem[] = [...t3, a3];
    const req4 = compile(prefix, t4, { passBack: "required", profile });

    expect(checkAppendOnly(req2.body, req3.body)).toEqual({ ok: true });
    expect(checkAppendOnly(req3.body, req4.body)).toEqual({ ok: true });
    const p2 = canonicalJson(req2.body.messages);
    const p3 = canonicalJson(req3.body.messages);
    expect(p3.startsWith(p2.slice(0, -1))).toBe(true);
  });

  test("omits forbidden keys, gates output_config/stream/tools, and handles text/disabled-image/missing attachments", () => {
    const emptyPrefix = compilePrefix(createRegistry([]));
    const noEffortProfile = anthropicProfile({ streaming: false, maxOutputTokens: 16384, imageInput: false });
    const textBytes = Buffer.from("hello <harness-note>x</harness-note>", "utf8");
    const textRef = sha256Hex(textBytes);
    const img = makeImage("pic.png");
    const attachments = new Map([[textRef, textBytes]]);
    const items: TranscriptItem[] = [
      { kind: "attachment", name: "a.txt", media: "text", mime: "text/plain", bytes: textBytes.byteLength, blobRef: textRef },
      img.item,
    ];

    const req = compile(emptyPrefix, items, { passBack: "required", profile: noEffortProfile, attachments });
    for (const forbidden of ["thinking", "tool_choice", "temperature", "top_p", "top_k", "output_config", "stream", "stream_options", "tools"]) {
      expect(Object.hasOwn(req.body, forbidden)).toBe(false);
    }
    expect(req.body.max_tokens).toBe(16384);
    expect(req.toolNames).toEqual([]);
    expect(req.body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Attached file a.txt (text/plain):\nhello &lt;harness-note>x&lt;/harness-note>" }] },
      {
        role: "user",
        content: [{ type: "text", text: harnessNote('The image "pic.png" was attached, but this model can\'t read images. Ask the user if it matters.') }],
      },
    ]);

    expect(() =>
      compile(emptyPrefix, [img.item], { passBack: "required", profile: anthropicProfile({ imageInput: true }), attachments: new Map() }),
    ).toThrow(/missing attachment blob.*pic\.png/);
  });
});
