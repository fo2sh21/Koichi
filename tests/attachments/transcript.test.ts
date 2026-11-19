import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAttachment, MAX_IMAGE_BYTES } from "../../src/context/attachments.ts";
import { compact, planSummaryRewrite } from "../../src/context/compaction.ts";
import { compile, compilePrefix } from "../../src/context/compiler.ts";
import { liveRows } from "../../src/context/mask.ts";
import { harnessNote } from "../../src/context/markers.ts";
import { estimateItemTokens } from "../../src/context/measure.ts";
import { readDbBlob, storeDbBlob } from "../../src/core/db-blobs.ts";
import { openLog, readRun, startRun } from "../../src/core/event-log.ts";
import { projectedTranscript, rebuildRunProjections, verifyProjections } from "../../src/core/projections.ts";
import {
  appendTranscript,
  ingestTranscriptItems,
  loadTranscriptItem,
  pairToolResults,
  roleOf,
  scrubTranscriptItem,
  type TranscriptItem,
  type TranscriptSource,
} from "../../src/core/transcript.ts";
import { defaultRegistry } from "../../src/tools/registry.ts";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lma-attach-tx-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

describe("attachment transcript item", () => {
  test("rejects non-user sources and non-base names", () => {
    const db = openLog(":memory:");
    const item: TranscriptItem = {
      kind: "attachment",
      name: "pic.png",
      media: "image",
      mime: "image/png",
      bytes: 10,
      blobRef: "a".repeat(64),
    };
    const badSources: TranscriptSource[] = ["model", "tool", "harness", "project_file"];
    for (const source of badSources) {
      expect(() => ingestTranscriptItems(db, [{ source, item }])).toThrow(/cannot come from source/);
    }
    expect(() =>
      ingestTranscriptItems(db, [{ source: "user", item: { ...item, name: "dir/pic.png" } }]),
    ).toThrow(/base name/);
    db.close();
  });

  test("roleOf is user and scrubber leaves attachment unchanged", () => {
    const item: TranscriptItem = {
      kind: "attachment",
      name: "notes.txt",
      media: "text",
      mime: "text/plain",
      bytes: 12,
      blobRef: "b".repeat(64),
    };
    expect(roleOf(item)).toBe("user");
    expect(scrubTranscriptItem(item)).toEqual({ item, secretFound: false, reasoningDropped: false });
  });

  test("round-trips through event log and blob store byte for byte", () => {
    const dir = makeTempDir("roundtrip");
    writeFileSync(join(dir, "diagram.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xfe, 0x01]));
    const bigPng = Buffer.alloc(1_500_000, 0x33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bigPng, 0);
    writeFileSync(join(dir, "large.png"), bigPng);
    writeFileSync(join(dir, "notes.md"), "# Plan\nAll good.\n", "utf8");

    const loadedPng = loadAttachment("diagram.png", { projectRoot: dir });
    const loadedBig = loadAttachment("large.png", { projectRoot: dir });
    const loadedMd = loadAttachment("notes.md", { projectRoot: dir });
    if (!loadedPng.ok || !loadedBig.ok || !loadedMd.ok) throw new Error("expected attachments to load");

    const dbPath = join(dir, "log.db");
    let db = openLog(dbPath);
    startRun(db, "r");
    const pngRef = storeDbBlob(db, loadedPng.content, { allowBinary: true, maxBytes: MAX_IMAGE_BYTES });
    const bigRef = storeDbBlob(db, loadedBig.content, { allowBinary: true, maxBytes: MAX_IMAGE_BYTES });
    const mdRef = storeDbBlob(db, loadedMd.content);

    const items: TranscriptItem[] = [
      { kind: "attachment", ...loadedPng.part, blobRef: pngRef },
      { kind: "attachment", ...loadedBig.part, blobRef: bigRef },
      { kind: "attachment", ...loadedMd.part, blobRef: mdRef },
    ];
    appendTranscript(db, "r", items.map((item) => ({ source: "user", item })));

    const events = readRun(db, "r").filter((e) => e.kind === "transcript.append");
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).not.toContain("# Plan");

    db.close();
    db = openLog(dbPath);

    const rows = projectedTranscript(db, "r");
    expect(rows.map((r) => ({ role: r.role, kind: r.item_kind, source: r.source }))).toEqual([
      { role: "user", kind: "attachment", source: "user" },
      { role: "user", kind: "attachment", source: "user" },
      { role: "user", kind: "attachment", source: "user" },
    ]);
    expect(rows.map((r) => loadTranscriptItem(db, r.blob_ref))).toEqual(items);
    expect(readDbBlob(db, pngRef).equals(loadedPng.content)).toBe(true);
    expect(readDbBlob(db, bigRef).equals(loadedBig.content)).toBe(true);
    expect(readDbBlob(db, mdRef).equals(loadedMd.content)).toBe(true);
    expect(verifyProjections(db, "r")).toEqual({ ok: true, diffs: [] });
    rebuildRunProjections(db, "r");
    expect(projectedTranscript(db, "r")).toEqual(rows);
    db.close();
  });
});

describe("attachment handling in compiler, compaction, measure and pairing", () => {
  test("compiler emits harness note when imageInput is unset and pairing keeps attachment", () => {
    const att: TranscriptItem = {
      kind: "attachment",
      name: "shot.png",
      media: "image",
      mime: "image/png",
      bytes: 128,
      blobRef: "c".repeat(64),
    };
    const items: TranscriptItem[] = [{ kind: "user_text", text: "look" }, att];
    expect(pairToolResults(items).items).toEqual(items);

    const prefix = compilePrefix(defaultRegistry());
    const messages = compile(prefix, items, { passBack: "none" }).body.messages as Record<string, unknown>[];
    expect(messages.slice(1)).toEqual([
      { role: "user", content: "look" },
      {
        role: "user",
        content: harnessNote('The image "shot.png" was attached, but this model can\'t read images. Ask the user if it matters.'),
      },
    ]);
  });

  test("measure counts text attachment bytes and fixed 1,000 tokens for images", () => {
    const textAtt: TranscriptItem = {
      kind: "attachment",
      name: "big.txt",
      media: "text",
      mime: "text/plain",
      bytes: 30_000,
      blobRef: "d".repeat(64),
    };
    const imgAtt: TranscriptItem = {
      kind: "attachment",
      name: "pic.png",
      media: "image",
      mime: "image/png",
      bytes: 4_000_000,
      blobRef: "e".repeat(64),
    };
    expect(estimateItemTokens(textAtt)).toBeGreaterThanOrEqual(10_000);
    expect(estimateItemTokens(imgAtt)).toBe(1_000);
  });

  test("compaction treats attachment like user_text", async () => {
    const db = openLog(":memory:");
    startRun(db, "r");
    const att: TranscriptItem = {
      kind: "attachment",
      name: "spec.md",
      media: "text",
      mime: "text/markdown",
      bytes: 600,
      blobRef: "f".repeat(64),
    };
    appendTranscript(db, "r", [
      { source: "user", item: att },
      { source: "model", item: { kind: "assistant", text: "reading", reasoning: [], toolCalls: [{ id: "c1", idGenerated: false, name: "read_file", args: {} }] } },
      { source: "tool", item: { kind: "tool_result", toolCallId: "c1", ok: true, content: "x".repeat(400) } },
      { source: "user", item: att },
      { source: "model", item: { kind: "assistant", text: "done", reasoning: [], toolCalls: [] } },
    ]);

    const rows = liveRows(db, "r");
    const plan = planSummaryRewrite(rows, 2);
    expect(plan).not.toBeNull();
    expect(plan!.kept.map((r) => r.item.kind)).toEqual(["attachment", "assistant"]);

    const res = await compact(db, "r", {
      prefixBytes: "{}",
      target: 1,
      mask: { keepTurns: 0, minChars: 10_000 },
      summarize: async () => "summary",
      keepTail: 0,
    });
    expect(res.steps.some((s) => s.strategy === "summarize")).toBe(true);
    expect(liveRows(db, "r").map((r) => r.item.kind)).toEqual(["attachment", "summary"]);
    db.close();
  });
});
