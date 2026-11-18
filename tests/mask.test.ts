import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { projectedTranscript, rebuildRunProjections, verifyProjections } from "../src/core/projections.ts";
import {
  appendTranscript,
  loadTranscriptItem,
  pairToolResults,
  type TranscriptEntry,
  type TranscriptItem,
} from "../src/core/transcript.ts";
import { canonicalJson } from "../src/core/jcs.ts";
import { compile, compilePrefix } from "../src/context/compiler.ts";
import { instructionFileEntries, type InstructionFile } from "../src/context/instruction-files.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { liveRows, maskStub, maskTranscript } from "../src/context/mask.ts";

type Db = ReturnType<typeof openLog>;
const opened: { db: Db; dir: string }[] = [];
afterAll(() => {
  for (const { db, dir } of opened) {
    try {
      db.close();
    } catch {}
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function setup(runId: string): Db {
  const dir = mkdtempSync(join(tmpdir(), `lma-mask-${process.pid}-${runId}-${Date.now()}-`));
  const db = openLog(join(dir, "log.db"));
  opened.push({ db, dir });
  startRun(db, runId);
  return db;
}

const big = (t: number | string) => `output ${t}\n${"x".repeat(2000)}`;

function fiveTurns(db: Db, runId: string): void {
  appendTranscript(db, runId, [{ source: "user", item: { kind: "user_text", text: "fix it" } }]);
  for (let t = 1; t <= 5; t++) {
    const id = `c${t}`;
    appendTranscript(db, runId, [
      {
        source: "model",
        item: {
          kind: "assistant",
          text: "",
          reasoning: [],
          toolCalls: [{ id, idGenerated: false, name: "read_file", args: { path: `f${t}.txt` } }],
        },
      },
      { source: "tool", item: { kind: "tool_result", toolCallId: id, ok: t % 2 === 0, content: big(t) } },
    ]);
  }
}

const messagesOf = (items: TranscriptItem[]) =>
  compile(compilePrefix(defaultRegistry()), items, { passBack: "none" }).body.messages as Record<string, unknown>[];

const toolIdOf = (item: TranscriptItem): string | null =>
  item.kind === "assistant" ? (item.toolCalls[0]?.id ?? null) : item.kind === "tool_result" ? item.toolCallId : null;

describe("maskStub", () => {
  test("exact wording, no blob ref and no seq", () => {
    expect(maskStub({ tool: "read_file", args: {}, chars: 1234, blobRef: "deadbeef" }, true)).toBe(
      "Output of read_file hidden to save context (1234 characters, succeeded). Run the call again if you need it.",
    );
    expect(maskStub({ tool: "read_file", args: {}, chars: 7, blobRef: "deadbeef" }, false)).toBe(
      "Output of read_file hidden to save context (7 characters, failed). Run the call again if you need it.",
    );
    expect(maskStub({ tool: "read_file", args: {}, chars: 7, blobRef: "deadbeef" }, false)).not.toContain("deadbeef");
  });
});

describe("maskTranscript over five turns", () => {
  test("keepTurns 2 masks the results of turns 1-3 only", () => {
    const db = setup("turns");
    fiveTurns(db, "turns");
    const before = liveRows(db, "turns");
    const out = maskTranscript(db, "turns", { keepTurns: 2, minChars: 500 });
    expect(out?.plan.masked).toBe(3);
    expect(out?.plan.savedChars).toBeGreaterThan(0);
    const after = liveRows(db, "turns");
    expect(after).toHaveLength(before.length);
    expect(after.filter((r) => r.item.kind === "tool_result" && r.item.masked).map((r) => (r.item as { toolCallId: string }).toolCallId)).toEqual([
      "c1",
      "c2",
      "c3",
    ]);
    for (const id of ["c4", "c5"]) {
      const row = after.find((r) => r.item.kind === "tool_result" && (r.item as { toolCallId: string }).toolCallId === id)!;
      expect((row.item as { masked?: unknown }).masked).toBeUndefined();
      expect((row.item as { content: string }).content).toBe(big(Number(id.slice(1))));
    }
  });

  test("order is kept and pairing reports no repairs", () => {
    const db = setup("order");
    fiveTurns(db, "order");
    const kindsBefore = liveRows(db, "order").map((r) => r.item.kind);
    const idsBefore = liveRows(db, "order").map((r) => toolIdOf(r.item));
    maskTranscript(db, "order", { keepTurns: 2, minChars: 500 });
    const after = liveRows(db, "order").map((r) => r.item);
    expect(after.map((i) => i.kind)).toEqual(kindsBefore);
    expect(after.map(toolIdOf)).toEqual(idsBefore);
    const pairing = pairToolResults(after);
    expect(pairing.synthesized).toEqual([]);
    expect(pairing.droppedOrphans).toBe(0);
  });

  test("compiled bytes match at every index except the masked results", () => {
    const db = setup("bytes");
    fiveTurns(db, "bytes");
    const beforeItems = liveRows(db, "bytes").map((r) => r.item);
    const msgsBefore = messagesOf(beforeItems);
    maskTranscript(db, "bytes", { keepTurns: 2, minChars: 500 });
    const afterItems = liveRows(db, "bytes").map((r) => r.item);
    const msgsAfter = messagesOf(afterItems);
    expect(msgsAfter).toHaveLength(msgsBefore.length);
    const maskedIdx = new Set(
      afterItems.flatMap((item, i) => (item.kind === "tool_result" && item.masked ? [i + 1] : [])),
    );
    expect(maskedIdx.size).toBe(3);
    msgsBefore.forEach((m, i) => {
      if (maskedIdx.has(i)) expect(canonicalJson(msgsAfter[i])).not.toBe(canonicalJson(m));
      else expect(canonicalJson(msgsAfter[i])).toBe(canonicalJson(m));
    });
  });

  test("re-appended unmasked rows keep their blobRef", () => {
    const db = setup("blobs");
    fiveTurns(db, "blobs");
    const before = liveRows(db, "blobs");
    maskTranscript(db, "blobs", { keepTurns: 2, minChars: 500 });
    const after = liveRows(db, "blobs");
    before.forEach((r, i) => {
      if (r.item.kind === "tool_result" && ["c1", "c2", "c3"].includes(r.item.toolCallId)) {
        expect(after[i]!.blobRef).not.toBe(r.blobRef);
      } else {
        expect(after[i]!.blobRef).toBe(r.blobRef);
      }
    });
  });

  test("each masked blobRef loads the original item and args match the call", () => {
    const db = setup("restore");
    fiveTurns(db, "restore");
    const before = new Map<string, TranscriptItem>();
    for (const r of liveRows(db, "restore")) {
      if (r.item.kind === "tool_result") before.set(r.item.toolCallId, r.item);
    }
    maskTranscript(db, "restore", { keepTurns: 2, minChars: 500 });
    for (const r of liveRows(db, "restore")) {
      if (r.item.kind !== "tool_result" || !r.item.masked) continue;
      expect(loadTranscriptItem(db, r.item.masked.blobRef)).toEqual(before.get(r.item.toolCallId)!);
      expect(r.item.masked.args).toEqual({ path: `f${r.item.toolCallId.slice(1)}.txt` });
      expect(r.item.masked.tool).toBe("read_file");
      expect(r.item.masked.chars).toBe((before.get(r.item.toolCallId) as { content: string }).content.length);
    }
  });

  test("exactly one mask rewrite is logged and projections verify", () => {
    const db = setup("logged");
    fiveTurns(db, "logged");
    maskTranscript(db, "logged", { keepTurns: 2, minChars: 500 });
    const rewrites = readRun(db, "logged").filter((e) => e.kind === "transcript.rewrite");
    expect(rewrites).toHaveLength(1);
    expect(JSON.parse(rewrites[0]!.payload).kind).toBe("mask");
    expect(verifyProjections(db, "logged")).toEqual({ ok: true, diffs: [] });
  });

  test("replay keeps the same compiled bytes", () => {
    const db = setup("replay");
    fiveTurns(db, "replay");
    maskTranscript(db, "replay", { keepTurns: 2, minChars: 500 });
    const msgsBefore = messagesOf(liveRows(db, "replay").map((r) => r.item));
    rebuildRunProjections(db, "replay");
    const msgsAfter = messagesOf(liveRows(db, "replay").map((r) => r.item));
    expect(msgsAfter).toEqual(msgsBefore);
  });
});

describe("rows that are never masked", () => {
  function setupMixed(runId: string): { db: Db; files: InstructionFile[]; events: number } {
    const db = setup(runId);
    const files: InstructionFile[] = [{ path: "AGENTS.md", content: `${"be terse\n".repeat(200)}`, truncated: false }];
    const user: TranscriptEntry[] = [{ source: "user", item: { kind: "user_text", text: "fix it" } }];
    appendTranscript(db, runId, user);
    appendTranscript(db, runId, instructionFileEntries(user.map((e) => e.item), files));
    appendTranscript(db, runId, [
      {
        source: "model",
        item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id: "c-small", idGenerated: false, name: "read_file", args: {} }] },
      },
      { source: "tool", item: { kind: "tool_result", toolCallId: "c-small", ok: true, content: "tiny" } },
    ]);
    appendTranscript(db, runId, [
      {
        source: "model",
        item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id: "c-synth", idGenerated: false, name: "read_file", args: {} }] },
      },
      { source: "tool", item: { kind: "tool_result", toolCallId: "c-synth", ok: true, content: big("synth"), synthetic: true } },
    ]);
    appendTranscript(db, runId, [
      {
        source: "model",
        item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id: "c-big", idGenerated: false, name: "read_file", args: { path: "big.txt" } }] },
      },
      { source: "tool", item: { kind: "tool_result", toolCallId: "c-big", ok: false, content: big("big") } },
    ]);
    appendTranscript(db, runId, [{ source: "tool", item: { kind: "tool_result", toolCallId: "ghost", ok: true, content: big("ghost") } }]);
    return { db, files, events: readRun(db, runId).length };
  }

  test("small, synthetic, project_file and unmatched results survive; the hfile pair still covers the file", () => {
    const { db, files } = setupMixed("mixed");
    const out = maskTranscript(db, "mixed", { keepTurns: 0, minChars: 500 });
    expect(out?.plan.masked).toBe(1);
    const items = liveRows(db, "mixed").map((r) => r.item);
    const byId = (id: string) => items.find((i) => i.kind === "tool_result" && i.toolCallId === id)! as { content: string; masked?: unknown };
    expect(byId("c-big").masked).toBeDefined();
    expect(byId("c-small").content).toBe("tiny");
    expect(byId("c-synth").content).toBe(big("synth"));
    expect(byId("ghost").content).toBe(big("ghost"));
    const hfile = items.find((i) => i.kind === "tool_result" && i.toolCallId.startsWith("hfile"))!;
    expect((hfile as { content: string }).content).toContain("be terse");
    expect(instructionFileEntries(items, files)).toEqual([]);
    expect(verifyProjections(db, "mixed")).toEqual({ ok: true, diffs: [] });
  });

  test("a second identical mask logs nothing and returns null", () => {
    const { db, events } = setupMixed("twice");
    expect(maskTranscript(db, "twice", { keepTurns: 0, minChars: 500 })?.plan.masked).toBe(1);
    const afterFirst = readRun(db, "twice").length;
    expect(afterFirst).toBe(events + 1);
    expect(maskTranscript(db, "twice", { keepTurns: 0, minChars: 500 })).toBeNull();
    expect(readRun(db, "twice")).toHaveLength(afterFirst);
    expect(projectedTranscript(db, "twice").filter((r) => r.superseded_by === null)).toHaveLength(liveRows(db, "twice").length);
  });
});

describe("nothing to mask", () => {
  test("all turns within keepTurns returns null and logs no event", () => {
    const db = setup("fresh");
    fiveTurns(db, "fresh");
    const events = readRun(db, "fresh").length;
    expect(maskTranscript(db, "fresh", { keepTurns: 5, minChars: 500 })).toBeNull();
    expect(readRun(db, "fresh")).toHaveLength(events);
  });
});
