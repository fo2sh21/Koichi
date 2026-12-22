import { expect, test } from "bun:test";
import { applyStashes } from "../src/context/recall/stash.ts";
import { STASH_MARK } from "../src/context/recall/handles.ts";
import { liveRows } from "../src/context/mask.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";

const call = (id: string, name: string, args: Record<string, unknown>, idGenerated = false) => ({ id, idGenerated, name, args });

test("duplicate call id in one assistant row pairs the second result with the second call", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r1");
    appendTranscript(db, "r1", [
      {
        source: "model",
        item: {
          kind: "assistant",
          text: "",
          reasoning: [],
          toolCalls: [call("dup", "read_file", { path: "a.ts" }), call("dup", "context_expand", { handle: "o1" })],
        },
      },
    ]);
    appendTranscript(db, "r1", [
      { source: "tool", item: { kind: "tool_result", toolCallId: "dup", ok: true, content: "FILE_A_CONTENT" } },
      { source: "tool", item: { kind: "tool_result", toolCallId: "dup", ok: true, content: "EXPANDED_O1_CONTENT" } },
    ]);
    appendTranscript(db, "r1", [
      { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [call("last", "read_file", { path: "b.ts" })] } },
      { source: "tool", item: { kind: "tool_result", toolCallId: "last", ok: true, content: "FILE_B" } },
    ]);
    const res = applyStashes(db, "r1");
    expect(res.refolded).toBe(1);
    const contents = liveRows(db, "r1")
      .flatMap((r) => (r.item.kind === "tool_result" ? [r.item.content] : []));
    expect(contents[0]).toBe("FILE_A_CONTENT");
    expect(contents[1]).toContain(`${STASH_MARK}expansion context_expand o1`);
  } finally {
    db.close();
  }
});

test("duplicate ids consume the next unused matching call while other ids keep their slot", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r2");
    appendTranscript(db, "r2", [
      {
        source: "model",
        item: {
          kind: "assistant",
          text: "",
          reasoning: [],
          toolCalls: [
            call("dup", "run_cmd", { command: "ls" }),
            call("other", "read_file", { path: "a.ts" }),
            call("dup", "context_expand", { handle: "o1" }),
          ],
        },
      },
    ]);
    appendTranscript(db, "r2", [
      { source: "tool", item: { kind: "tool_result", toolCallId: "dup", ok: true, content: "CMD_OUT" } },
      { source: "tool", item: { kind: "tool_result", toolCallId: "other", ok: true, content: "FILE_A" } },
      { source: "tool", item: { kind: "tool_result", toolCallId: "dup", ok: true, content: "EXPANDED_O1_CONTENT" } },
    ]);
    appendTranscript(db, "r2", [
      { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [call("last", "read_file", { path: "b.ts" })] } },
      { source: "tool", item: { kind: "tool_result", toolCallId: "last", ok: true, content: "FILE_B" } },
    ]);
    const res = applyStashes(db, "r2");
    expect(res.refolded).toBe(1);
    const contents = liveRows(db, "r2").flatMap((r) => (r.item.kind === "tool_result" ? [r.item.content] : []));
    expect(contents.slice(0, 3)).toEqual(["CMD_OUT", "FILE_A", expect.stringContaining(`${STASH_MARK}expansion context_expand o1`)]);
  } finally {
    db.close();
  }
});

test("logs with unique call ids keep the same pairing and output", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r3");
    appendTranscript(db, "r3", [
      {
        source: "model",
        item: {
          kind: "assistant",
          text: "",
          reasoning: [],
          toolCalls: [call("c1", "read_file", { path: "a.ts" }), call("c2", "context_expand", { handle: "o1" })],
        },
      },
    ]);
    appendTranscript(db, "r3", [
      { source: "tool", item: { kind: "tool_result", toolCallId: "c1", ok: true, content: "FILE_A" } },
      { source: "tool", item: { kind: "tool_result", toolCallId: "c2", ok: true, content: "EXPANDED_O1_CONTENT" } },
    ]);
    appendTranscript(db, "r3", [
      { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [call("last", "read_file", { path: "b.ts" })] } },
      { source: "tool", item: { kind: "tool_result", toolCallId: "last", ok: true, content: "FILE_B" } },
    ]);
    const before = liveRows(db, "r3");
    const res = applyStashes(db, "r3");
    expect(res.refolded).toBe(1);
    const after = liveRows(db, "r3");
    expect(after[0]!.blobRef).toBe(before[0]!.blobRef);
    expect(after[1]!.blobRef).toBe(before[1]!.blobRef);
    expect(after[3]!.blobRef).toBe(before[3]!.blobRef);
    expect(after[4]!.blobRef).toBe(before[4]!.blobRef);
    expect(after[2]!.item).toMatchObject({ kind: "tool_result", content: `${STASH_MARK}expansion context_expand o1; call it again to see it.]` });
  } finally {
    db.close();
  }
});
