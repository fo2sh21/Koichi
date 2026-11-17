import { describe, test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeTranscriptItem,
  encodeTranscriptItem,
  ingestTranscriptItems,
  loadTranscriptItem,
  pairToolResults,
  scrubTranscriptItem,
  seedItemsFromV1,
  SYNTHETIC_RESULT_TEXT,
  type TranscriptItem,
} from "../src/core/transcript.ts";

const j = (...a: string[]) => a.join("");
const GH = j("ghp_", "A".repeat(24));
// A signature that happens to contain secret-shaped runs: must survive byte for byte.
const SIG = j("EqQBCkgIARABGAIiQ", "hf", "_abcdefgh12345", "AKIA", "ABCDEFGHIJKLMNOP", "+/=é");
const stateDir = () => join(mkdtempSync(join(tmpdir(), "lma-tx-")), "state");

const assistant = (over: Partial<TranscriptItem & { kind: "assistant" }> = {}): TranscriptItem => ({
  kind: "assistant",
  text: "ok",
  reasoning: [],
  toolCalls: [],
  ...over,
});

describe("scrub at ingestion", () => {
  test("text, tool args and tool results are redacted", () => {
    const a = scrubTranscriptItem(assistant({ text: `key ${GH}`, toolCalls: [{ id: "c1", idGenerated: false, name: "write_file", args: { content: GH } }] }));
    expect(a.secretFound).toBe(true);
    expect(JSON.stringify(a.item)).not.toContain(GH);
    const r = scrubTranscriptItem({ kind: "tool_result", toolCallId: "c1", ok: true, content: `x ${GH}` });
    expect((r.item as { content: string }).content).toBe("x [REDACTED:VALUE]");
  });

  test("opaque provider fields are never edited, even when they look like secrets", () => {
    const s = scrubTranscriptItem(assistant({ reasoning: [{ field: "thinking", text: "plan", opaque: { signature: SIG } }] }));
    expect(s.secretFound).toBe(false);
    expect((s.item as { reasoning: { opaque?: { signature?: string } }[] }).reasoning[0].opaque?.signature).toBe(SIG);
  });

  test("a secret inside thinking drops that whole block and its signature", () => {
    const s = scrubTranscriptItem(
      assistant({
        reasoning: [
          { field: "thinking", text: `use ${GH}`, opaque: { signature: SIG } },
          { field: "thinking", text: "fine", opaque: { signature: "s2" } },
        ],
      }),
    );
    expect(s.reasoningDropped).toBe(true);
    const r = (s.item as { reasoning: unknown[] }).reasoning;
    expect(r[0]).toEqual({ field: "thinking", text: "", dropped: "secret" });
    expect(r[1]).toEqual({ field: "thinking", text: "fine", opaque: { signature: "s2" } });
  });
});

describe("blob encoding", () => {
  test("opaque fields round-trip byte for byte through the blob store", () => {
    const dir = stateDir();
    const item = assistant({ reasoning: [{ field: "thinking", text: "t", opaque: { signature: SIG, redactedData: SIG + "x", thoughtSignature: "ts" } }] });
    const stored = ingestTranscriptItems(dir, [{ source: "model", item }]);
    expect(loadTranscriptItem(dir, stored.meta[0].blobRef)).toEqual(item);
    expect(decodeTranscriptItem(encodeTranscriptItem(item))).toEqual(item);
  });

  test("ingestion returns per-item metadata so projections never read blobs", () => {
    const dir = stateDir();
    const stored = ingestTranscriptItems(dir, [
      { source: "user", item: { kind: "user_text", text: "hi" } },
      { source: "model", item: assistant({ toolCalls: [{ id: "c1", idGenerated: true, name: "read_file", args: { path: "a" } }] }) },
      { source: "tool", item: { kind: "tool_result", toolCallId: "c1", ok: true, content: "A" } },
    ]);
    expect(stored.meta.map(({ blobRef: _b, ...m }) => m)).toEqual([
      { idx: 0, role: "user", itemKind: "user_text", source: "user" },
      { idx: 1, role: "assistant", itemKind: "assistant", source: "model", toolCallIds: ["c1"] },
      { idx: 2, role: "tool", itemKind: "tool_result", source: "tool", toolCallId: "c1" },
    ]);
  });

  test("a secret is scrubbed before storage, so the blob store accepts it", () => {
    const dir = stateDir();
    const stored = ingestTranscriptItems(dir, [{ source: "tool", item: { kind: "tool_result", toolCallId: "c", ok: true, content: GH } }]);
    expect(stored.secretFound).toBe(true);
    expect(JSON.stringify(loadTranscriptItem(dir, stored.meta[0].blobRef))).not.toContain(GH);
  });
});

describe("pairing and repair", () => {
  const call = (id: string) => ({ id, idGenerated: false, name: "read_file", args: {} });
  const res = (id: string): TranscriptItem => ({ kind: "tool_result", toolCallId: id, ok: true, content: id });

  test("a call with no result gets one synthetic ok:false result, in call order", () => {
    const out = pairToolResults([assistant({ toolCalls: [call("a"), call("b"), call("c")] }), res("c"), res("a")]);
    expect(out.synthesized).toEqual(["b"]);
    expect(out.items.slice(1)).toEqual([
      res("a"),
      { kind: "tool_result", toolCallId: "b", ok: false, content: SYNTHETIC_RESULT_TEXT, synthetic: true },
      res("c"),
    ]);
  });

  test("orphan and duplicate results are dropped from the outbound view only", () => {
    const input: TranscriptItem[] = [res("x"), { kind: "user_text", text: "u" }, assistant({ toolCalls: [call("a")] }), res("a"), res("a"), res("zz")];
    const snapshot = JSON.stringify(input);
    const out = pairToolResults(input);
    expect(out.droppedOrphans).toBe(3);
    expect(out.items).toEqual([{ kind: "user_text", text: "u" }, assistant({ toolCalls: [call("a")] }), res("a")]);
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  test("a result that arrives after a later user item is an orphan", () => {
    const out = pairToolResults([assistant({ toolCalls: [call("a")] }), { kind: "user_text", text: "u" }, res("a")]);
    expect(out.synthesized).toEqual(["a"]);
    expect(out.droppedOrphans).toBe(1);
  });
});

describe("seed for runs paused under M0 code", () => {
  test("task prompt becomes the first user item, observations one prior-context item", () => {
    const items = seedItemsFromV1(
      { id: "m", nodes: [{ id: "a", kind: "model", prompt: "Fix the bug" }, { id: "b", kind: "model", prompt: "Fix the bug" }] as never },
      [{ tool: "read_file", ok: true }],
    );
    expect(items[0]).toEqual({ kind: "user_text", text: "Fix the bug" });
    expect(items[1].kind).toBe("prior_context");
    expect((items[1] as { text: string }).text).toContain('"tool":"read_file"');
  });

  test("no prompt and no observations still gives one user item", () => {
    expect(seedItemsFromV1({ id: "m", nodes: [] }, [])).toEqual([{ kind: "user_text", text: "Task: m" }]);
  });
});
