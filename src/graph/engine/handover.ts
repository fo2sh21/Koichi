import { unscrubHomeDir } from "../../core/checkpoint-multipath.ts";
import { appendEvent, readRun } from "../../core/event-log.ts";
import { sha256Hex } from "../../core/state-dir.ts";
import {
  appendTranscript,
  loadTranscriptItem,
  pairToolResults,
  type TranscriptEntry,
  type TranscriptItem,
} from "../../core/transcript.ts";
import { projectedTranscript } from "../../core/projections.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { recordToolReadSet, type ReadSet } from "../../tools/read-set.ts";

export interface HandoverPin {
  snapshotHash: string;
  registryVersion: string | null;
}

export interface HandoverSeed {
  items: TranscriptEntry[];
  readSet: ReadSet;
  modelWritten: string[];
  providerSessionId?: string;
  compactionSessionId: string | null;
  fromPin: HandoverPin | null;
}

const WINDOW_ITEMS = 30;
const WRITING_TOOLS = new Set(["write_file", "edit_file", "hashline_edit", "move_path", "delete_path"]);

function parsePayload(payload: string): Record<string, unknown> | null {
  try {
    const p: unknown = JSON.parse(payload);
    return typeof p === "object" && p !== null ? (p as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function asAbs(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? unscrubHomeDir(value) : null;
}

function providerSessionFromEvents(events: { kind: string; payload: string }[]): {
  providerSessionId?: string;
  compactionSessionId: string | null;
} {
  let fallback: string | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.kind === "model.request" || e.kind === "governor.compacted") {
      const p = parsePayload(e.payload);
      const sid = typeof p?.sessionId === "string" && p.sessionId !== "" ? p.sessionId : undefined;
      if (!sid) continue;
      if (e.kind === "governor.compacted") return { providerSessionId: sid, compactionSessionId: sid };
      if (p?.purpose === "summary") fallback ??= sid;
      else return { providerSessionId: sid, compactionSessionId: null };
    }
  }
  return fallback === undefined ? { compactionSessionId: null } : { providerSessionId: fallback, compactionSessionId: null };
}

function sourceFor(item: TranscriptItem): TranscriptEntry["source"] {
  switch (item.kind) {
    case "user_text":
      return "user";
    case "assistant":
      return "model";
    case "tool_result":
      return "tool";
    default:
      return "harness";
  }
}

function replayResult(seed: HandoverSeed, tool: string, output: unknown): void {
  const out = (typeof output === "object" && output !== null ? output : {}) as Record<string, unknown>;
  if (tool === "read_file") {
    const abs = asAbs(out.abs);
    if (abs === null || out.truncated === true || typeof out.content !== "string") return;
    seed.readSet[abs] = sha256Hex(out.content);
    return;
  }
  if (tool === "write_file" || tool === "edit_file" || tool === "hashline_edit") {
    const abs = asAbs(out.abs);
    if (abs === null) return;
    recordToolReadSet(seed.readSet, tool, abs, output);
    seed.modelWritten.push(abs);
    return;
  }
  if (tool === "move_path") {
    const from = asAbs(out.fromAbs);
    const to = asAbs(out.abs);
    if (from !== null) seed.modelWritten.push(from);
    if (to !== null) seed.modelWritten.push(to);
    return;
  }
  if (tool === "delete_path") {
    const abs = asAbs(out.abs);
    if (abs !== null) seed.modelWritten.push(abs);
  }
}

export function buildHandoverSeed(db: Database, fromRunId: string): HandoverSeed {
  const events = readRun(db, fromRunId);
  const { providerSessionId, compactionSessionId } = providerSessionFromEvents(events);
  const seed: HandoverSeed = {
    items: [],
    readSet: {},
    modelWritten: [],
    ...(providerSessionId === undefined ? {} : { providerSessionId }),
    compactionSessionId,
    fromPin: null,
  };
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.kind !== "plan.state" || (e.actor !== "kernel" && e.actor !== "user")) continue;
    const hash = parsePayload(e.payload)?.registrySnapshotHash;
    if (typeof hash === "string" && hash !== "") seed.fromPin = { snapshotHash: hash, registryVersion: null };
    break;
  }
  for (const e of events) {
    if (e.kind !== "tool.result") continue;
    const p = parsePayload(e.payload);
    if (typeof p?.tool !== "string") continue;
    if (p.tool === "read_file" || WRITING_TOOLS.has(p.tool)) replayResult(seed, p.tool, p?.output);
  }
  seed.modelWritten = Array.from(new Set(seed.modelWritten));
  const rows = projectedTranscript(db, fromRunId).filter((r) => r.superseded_by === null);
  const tail = rows.slice(-WINDOW_ITEMS).map((r) => loadTranscriptItem(db, r.blob_ref));
  const paired = pairToolResults(tail.filter((it) => it.kind !== "attachment")).items;
  const pairs = paired.filter((it) => it.kind === "assistant" && it.toolCalls.length > 0).length;
  const synthesized = paired.filter((it) => it.kind === "tool_result" && it.synthetic === true).length;
  seed.items = paired.map((item) => ({ source: sourceFor(item), item }));
  seed.items.push({
    source: "harness",
    item: {
      kind: "summary",
      text: `Handover from run ${fromRunId}: carried ${paired.length} transcript items (${pairs} tool pairs, ${synthesized} synthesized), ${Object.keys(seed.readSet).length} read-set files, ${seed.modelWritten.length} model-written paths.${seed.providerSessionId ? ` Provider session ${seed.providerSessionId}.` : ""}${seed.fromPin ? ` Tool pin ${seed.fromPin.snapshotHash.slice(0, 12)}.` : ""}`,
    },
  });
  return seed;
}

export function appendHandover(
  db: Database,
  runId: string,
  fromRunId: string,
  seed: HandoverSeed,
  toPin: HandoverPin,
): { transcriptRefs: string[] } {
  const stored = appendTranscript(db, runId, seed.items);
  const transcriptRefs = stored.stored.meta.map((m) => m.blobRef);
  appendEvent(
    db,
    runId,
    "session.handover",
    {
      fromRunId,
      runId,
      transcriptRefs,
      readSet: seed.readSet,
      modelWritten: seed.modelWritten,
      compaction: seed.compactionSessionId ? { sessionId: seed.compactionSessionId } : null,
      pin: { from: seed.fromPin, to: toPin },
      carried: {
        items: seed.items.length,
        synthesized: pairToolResults(seed.items.map((e) => e.item)).synthesized,
      },
    },
    { actor: "kernel" },
  );
  return { transcriptRefs };
}
