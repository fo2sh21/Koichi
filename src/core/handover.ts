import { unscrubHomeDir } from "./checkpoint-multipath.ts";
import { appendEvent, readRun } from "./event-log.ts";
import { sha256Hex } from "./state-dir.ts";
import {
  appendTranscript,
  loadTranscriptItem,
  pairToolResults,
  type TranscriptEntry,
  type TranscriptItem,
  type TranscriptSource,
} from "./transcript.ts";
import { projectedTranscript } from "./projections.ts";
import type { SqlDb as Database } from "./sqlite.ts";
import { hookChangedNote, parseHookChangedEvent, resolveHookChangedAbs, type ParsedHookChanged } from "./store/hook-changes.ts";
import { hashCanonicalPath, rootRealOf } from "../tools/contracts.ts";
import { recordToolReadSet, type ReadSet } from "../tools/read-set.ts";
import type { TodoItem } from "../tools/todo.ts";

export interface HandoverPin {
  snapshotHash: string;
  registryVersion: string | null;
}

export interface HandoverSeed {
  items: TranscriptEntry[];
  readSet: ReadSet;
  modelWritten: string[];
  todo?: TodoItem[];
  activeToolsets: string[];
  providerSessionId?: string;
  compactionSessionId: string | null;
  fromPin: HandoverPin | null;
}

const SOURCES: ReadonlySet<string> = new Set(["user", "model", "tool", "external", "harness", "project_file"]);
const TODO_STATUSES: ReadonlySet<string> = new Set(["pending", "in_progress", "done"]);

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

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v !== "") : [];
}

function todoItems(value: unknown): TodoItem[] {
  if (!Array.isArray(value) || value.length > 50) return [];
  const out: TodoItem[] = [];
  let active = 0;
  for (const item of value) {
    if (typeof item !== "object" || item === null) return [];
    const rec = item as Record<string, unknown>;
    if (typeof rec.content !== "string" || rec.content.length < 1 || rec.content.length > 300) return [];
    if (typeof rec.status !== "string" || !TODO_STATUSES.has(rec.status)) return [];
    if (rec.status === "in_progress") active++;
    if (active > 1) return [];
    out.push({ content: rec.content, status: rec.status as TodoItem["status"] });
  }
  return out;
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
      if (typeof p?.purpose === "string" && p.purpose !== "") fallback ??= sid;
      else return { providerSessionId: sid, compactionSessionId: null };
    }
  }
  return fallback === undefined ? { compactionSessionId: null } : { providerSessionId: fallback, compactionSessionId: null };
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
    if (from !== null) {
      delete seed.readSet[from];
      seed.modelWritten.push(from);
    }
    if (to !== null) seed.modelWritten.push(to);
    return;
  }
  if (tool === "delete_path") {
    const abs = asAbs(out.abs);
    if (abs === null) return;
    delete seed.readSet[abs];
    seed.modelWritten.push(abs);
  }
}

function seedFromPriorHandover(seed: HandoverSeed, payload: Record<string, unknown> | null): void {
  const prior = payload?.readSet;
  if (typeof prior === "object" && prior !== null) {
    for (const [abs, hash] of Object.entries(prior as Record<string, unknown>)) {
      if (typeof hash === "string") seed.readSet[abs] = hash;
    }
  }
  seed.modelWritten.push(...strings(payload?.modelWritten));
  if (Array.isArray(payload?.todo)) seed.todo = todoItems(payload.todo);
  seed.activeToolsets.push(...strings(payload?.activeToolsets));
}

function carriedTranscript(db: Database, fromRunId: string, untilSeq?: number): TranscriptEntry[] {
  const rows = projectedTranscript(db, fromRunId).filter(
    (r) => untilSeq === undefined ? r.superseded_by === null : r.seq < untilSeq && (r.superseded_by === null || r.superseded_by >= untilSeq),
  );
  const loaded = rows.map((r) => ({ item: loadTranscriptItem(db, r.blob_ref), source: r.source }));
  const sourceOf = new Map<TranscriptItem, TranscriptSource>();
  for (const l of loaded) sourceOf.set(l.item, SOURCES.has(l.source) ? (l.source as TranscriptSource) : "harness");
  return pairToolResults(loaded.map((l) => l.item))
    .items.filter((item) => !(item.kind === "note" && item.text.startsWith("Scratch folder:")))
    .map((item) => ({ source: sourceOf.get(item) ?? "tool", item }));
}

export interface HandoverSeedOptions {
  stateDir?: string;
  projectRoot?: string;
}

export function buildHandoverSeed(
  db: Database,
  fromRunId: string,
  untilSeq?: number,
  opts?: HandoverSeedOptions,
): HandoverSeed {
  const allEvents = readRun(db, fromRunId);
  const events = untilSeq === undefined ? allEvents : allEvents.filter((e) => e.seq < untilSeq);
  const { providerSessionId, compactionSessionId } = providerSessionFromEvents(events);
  const rootReal = opts?.projectRoot ? (rootRealOf(opts.projectRoot) ?? opts.projectRoot) : null;
  const absByHash = new Map<string, string>();
  const indexKnownAbs = (): void => {
    for (const k of Object.keys(seed.readSet)) absByHash.set(hashCanonicalPath(k), k);
    for (const m of seed.modelWritten) absByHash.set(hashCanonicalPath(m), m);
  };
  const seed: HandoverSeed = {
    items: [],
    readSet: {},
    modelWritten: [],
    todo: [],
    activeToolsets: [],
    ...(providerSessionId === undefined ? {} : { providerSessionId }),
    compactionSessionId,
    fromPin: null,
  };
  for (let i = events.length - 1; i >= 0 && seed.fromPin === null; i--) {
    const e = events[i]!;
    if (e.kind !== "plan.state" || e.actor !== "kernel") continue;
    const hash = parsePayload(e.payload)?.registrySnapshotHash;
    if (typeof hash === "string" && hash !== "") seed.fromPin = { snapshotHash: hash, registryVersion: null };
  }
  const todoProposals = new Map<number, unknown>();
  const pendingHookChanges: ParsedHookChanged[] = [];
  for (const e of events) {
    if (e.kind === "session.handover" && e.actor === "kernel") {
      seedFromPriorHandover(seed, parsePayload(e.payload));
      indexKnownAbs();
      continue;
    }
    if (e.kind === "model.request" && e.actor === "kernel") {
      const purpose = parsePayload(e.payload)?.purpose;
      if (typeof purpose !== "string" || purpose === "") pendingHookChanges.length = 0;
      continue;
    }
    if (e.kind === "hook.changed" && e.actor === "kernel") {
      const parsed = parseHookChangedEvent(e, { stateDir: opts?.stateDir });
      if (!parsed) continue;
      pendingHookChanges.push(parsed);
      indexKnownAbs();
      const clearAll = parsed.truncated || parsed.incomplete === true;
      if (clearAll) {
        for (const k of Object.keys(seed.readSet)) delete seed.readSet[k];
      }
      for (const file of parsed.files) {
        if (!clearAll) {
          for (const k of Object.keys(seed.readSet)) {
            if (hashCanonicalPath(k) === file.absHash) delete seed.readSet[k];
          }
        }
        const resolved =
          absByHash.get(file.absHash) ??
          (rootReal ? resolveHookChangedAbs(rootReal, file) : null) ??
          file.path;
        seed.modelWritten.push(resolved);
      }
      continue;
    }
    if (e.kind === "toolset.swapped" && e.actor === "kernel") {
      seed.activeToolsets.push(...strings(parsePayload(e.payload)?.toolsets));
      continue;
    }
    if (e.kind === "tool.proposed") {
      const p = parsePayload(e.payload);
      if (p?.tool === "todo") todoProposals.set(e.id, p.args);
      continue;
    }
    if (e.kind !== "tool.result") continue;
    const p = parsePayload(e.payload);
    if (typeof p?.tool !== "string") continue;
    if (p.tool === "todo") {
      if (p.ok === true && typeof p.proposalId === "number" && todoProposals.has(p.proposalId)) {
        const args = todoProposals.get(p.proposalId);
        const items = typeof args === "object" && args !== null ? (args as Record<string, unknown>).items : undefined;
        if (Array.isArray(items)) seed.todo = todoItems(items);
      }
      continue;
    }
    replayResult(seed, p.tool, p.output);
  }
  seed.modelWritten = Array.from(new Set(seed.modelWritten));
  seed.activeToolsets = Array.from(new Set(seed.activeToolsets));
  seed.items = carriedTranscript(db, fromRunId, untilSeq);
  const emitted = new Set<string>();
  for (const parsed of pendingHookChanges) {
    const text = hookChangedNote(parsed);
    if (text === null || emitted.has(text)) continue;
    emitted.add(text);
    seed.items.push({ source: "harness", item: { kind: "note", text } });
  }
  return seed;
}

export function appendHandover(
  db: Database,
  runId: string,
  fromRunId: string,
  seed: HandoverSeed,
  toPin: HandoverPin,
  cut?: { seq: number },
): { transcriptRefs: string[] } {
  const transcriptRefs = seed.items.length > 0 ? appendTranscript(db, runId, seed.items, fromRunId).stored.meta.map((m) => m.blobRef) : [];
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
      ...(seed.todo && seed.todo.length > 0 ? { todo: seed.todo } : {}),
      activeToolsets: seed.activeToolsets,
      compaction: seed.compactionSessionId ? { sessionId: seed.compactionSessionId } : null,
      pin: { from: seed.fromPin, to: toPin },
      ...(cut === undefined ? {} : { cut }),
      carried: {
        items: seed.items.length,
        synthesized: seed.items.filter((e) => e.item.kind === "tool_result" && e.item.synthetic === true).length,
      },
    },
    { actor: "kernel" },
  );
  return { transcriptRefs };
}
