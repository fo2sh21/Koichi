import type { ToolRegistry } from "../../tools/registry.ts";
import { appendEvent, type LogEvent } from "../../core/event-log.ts";
import { readDbBlob } from "../../core/db-blobs.ts";
import { decodeTranscriptItem } from "../../core/transcript.ts";
import { projectedSession, sessionTurnRuns, sessionUsage } from "../../core/session-projections.ts";
import type { SqlDb } from "../../core/sqlite.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import type { EventItem } from "../../protocol/events.ts";
import { askIdAtPause, askIdBeforeRow } from "../ask-id.ts";
import { projectEvents } from "../project.ts";
import { jsonRpcError } from "./errors.ts";
import { clean, renderMarkdown, scrubExportItem } from "./export-render.ts";

export const EXPORT_MAX_BYTES = 50 * 1024 * 1024;
export const EXPORT_CHUNK_SIZE = 64 * 1024;
export const EXPORT_HIGH_WATER_BYTES = 256 * 1024;

export interface ExportDeps {
  db: SqlDb;
  send: (method: string, params: unknown) => void;
  isClosed: () => boolean;
  bufferedBytes?: () => number;
  chunkSize?: number;
  stallTimeoutMs?: number;
}

const EXPORT_STALL_TIMEOUT_MS = 60_000;

interface ExportSegment {
  runId: string;
  item: EventItem;
}

function loadBlob(db: SqlDb): (ref: string) => unknown {
  return (ref: string) => {
    try {
      return decodeTranscriptItem(readDbBlob(db, ref).toString("utf8"));
    } catch {
      return null;
    }
  };
}

function proposalArgs(db: SqlDb): (proposalEventId: number) => { tool: string; args: unknown } | null {
  return (proposalEventId: number) => {
    try {
      const row = db
        .query("SELECT kind, payload FROM events WHERE id = ?")
        .get(proposalEventId) as { kind: string; payload: string } | null;
      if (!row || row.kind !== "tool.proposed") return null;
      const rec = JSON.parse(row.payload) as Record<string, unknown>;
      if (typeof rec["tool"] !== "string") return null;
      return { tool: rec["tool"], args: "args" in rec ? rec["args"] : {} };
    } catch {
      return null;
    }
  };
}

function pausedProposalBefore(db: SqlDb): (runId: string, rowId: number) => number | null {
  return (runId: string, rowId: number) => {
    const row = db
      .query("SELECT parent_id FROM events WHERE run_id = ? AND id < ? AND kind = 'run.paused' ORDER BY id DESC LIMIT 1")
      .get(runId, rowId) as { parent_id: number | null } | null;
    return row?.parent_id ?? null;
  };
}

export function buildSessionExport(db: SqlDb, sessionId: string, format: "markdown" | "jsonl", registry?: ToolRegistry): string {
  const session = projectedSession(db, sessionId);
  if (!session) {
    throw jsonRpcError(ERROR_CODES.not_found, `unknown session: ${sessionId}`);
  }
  const turnRuns = sessionTurnRuns(db, sessionId);
  const runIds = [sessionId, ...turnRuns.map((t) => t.runId)];
  const turnOf = new Map<string, number>();
  for (const t of turnRuns) turnOf.set(t.runId, t.turn);
  const rows = db
    .query(`SELECT * FROM events WHERE run_id IN (${runIds.map(() => "?").join(",")}) ORDER BY id ASC`)
    .all(...runIds) as LogEvent[];
  const rewinds: { id: number; checkpointId: number; runId: string; cutSeq: number }[] = [];
  for (const row of rows) {
    if (row.kind !== "session.rewound") continue;
    try {
      const p = JSON.parse(row.payload) as Record<string, unknown>;
      if (typeof p.runId !== "string" || typeof p.cutSeq !== "number" || !Number.isInteger(p.cutSeq)) continue;
      const checkpointId = typeof p.checkpointId === "number" ? p.checkpointId : 0;
      rewinds.push({ id: row.id, checkpointId, runId: p.runId, cutSeq: p.cutSeq });
    } catch {
      continue;
    }
  }
  const cutTurnOf = (runId: string): number => {
    if (runId === sessionId) return 0;
    return turnOf.get(runId) ?? -1;
  };
  const isCut = (row: LogEvent): boolean => {
    if (row.kind === "session.rewound" || row.kind === "command.output") return false;
    for (const r of rewinds) {
      if (r.id <= row.id) continue;
      if (row.run_id === r.runId && row.seq >= r.cutSeq) return true;
      const rowTurn = cutTurnOf(row.run_id);
      if (rowTurn < 0) continue;
      let ckptTurn = 0;
      if (r.runId !== sessionId) {
        const t = turnOf.get(r.runId);
        ckptTurn = t ?? 0;
      }
      if (rowTurn > ckptTurn) return true;
    }
    return false;
  };
  const carried = new Set<number>();
  let prev: LogEvent | null = null;
  for (const row of rows) {
    if (row.kind === "session.handover" && prev !== null && prev.run_id === row.run_id && prev.kind === "transcript.append") {
      carried.add(prev.id);
    }
    prev = row;
  }
  const load = loadBlob(db);
  const proposal = proposalArgs(db);
  const pausedBefore = pausedProposalBefore(db);
  const statuses = new Map<string, string>();
  const segments: ExportSegment[] = [];
  const markers: { pos: number; checkpointId: number; runId: string }[] = [];
  for (const row of rows) {
    if (row.kind === "session.rewound") {
      try {
        const p = JSON.parse(row.payload) as Record<string, unknown>;
        const checkpointId = typeof p.checkpointId === "number" ? p.checkpointId : 0;
        markers.push({ pos: segments.length, checkpointId, runId: row.run_id });
      } catch {
        continue;
      }
      continue;
    }
    if (isCut(row)) continue;
    if (
      row.kind === "run.completed" ||
      row.kind === "run.failed" ||
      row.kind === "run.done_unverified" ||
      row.kind === "run.interrupted"
    ) {
      statuses.set(row.run_id, row.kind.slice("run.".length));
    }
    if (carried.has(row.id)) continue;
    let projected: EventItem[];
    try {
      projected = projectEvents(row, {
        loadBlob: load,
        proposalArgs: proposal,
        pausedProposalBefore: pausedBefore,
        pauseAskIdFor: (runId, pauseEventId, proposalId) =>
          askIdAtPause(db, runId, pauseEventId) ?? (proposalId !== null ? `p${proposalId}` : `e${pauseEventId}`),
        pausedAskBefore: (runId, rowId) => askIdBeforeRow(db, runId, rowId),
        ...(registry ? { registry } : {}),
      });
    } catch {
      continue;
    }
    for (const item of projected) {
      if (item.type === "reasoning") continue;
      const scrubbed = scrubExportItem(item);
      if (scrubbed) segments.push({ runId: row.run_id, item: scrubbed });
    }
  }
  let payloadText: string;
  if (format === "jsonl") {
    const lines = [
      JSON.stringify({ v: 1, sessionId, session, exportedAt: rows.length > 0 ? rows[rows.length - 1]!.id : 0 }),
    ];
    for (const seg of segments) lines.push(JSON.stringify(seg.item));
    payloadText = `${lines.join("\n")}\n`;
  } else {
    const usage = sessionUsage(db, sessionId);
    const parts: string[] = [
      `# Session ${sessionId}`,
      "",
      `mode: ${session.mode}; model: ${session.model ?? "default"}; turns: ${turnRuns.length}; tokens: ${usage.input} in / ${usage.output} out; cost: $${usage.cost.toFixed(6)} USD`,
      "",
    ];
    let currentRun: string | null = null;
    const pushHeader = (runId: string): void => {
      if (runId !== currentRun) {
        currentRun = runId;
        const turn = turnOf.get(runId);
        if (turn === undefined) {
          parts.push("## Session notes", "");
        } else {
          const status = statuses.get(runId);
          parts.push(`## Turn ${turn}${status ? ` (${status})` : ""}`, "");
        }
      }
    };
    let mi = 0;
    const orderedMarkers = [...markers].sort((a, b) => a.pos - b.pos);
    for (let i = 0; i <= segments.length; i++) {
      while (mi < orderedMarkers.length && orderedMarkers[mi]!.pos === i) {
        const m = orderedMarkers[mi]!;
        pushHeader(m.runId);
        parts.push(`Rewound to checkpoint ${m.checkpointId}`, "");
        mi++;
      }
      if (i >= segments.length) break;
      const seg = segments[i]!;
      pushHeader(seg.runId);
      const rendered = renderMarkdown(seg.item);
      if (rendered === null) continue;
      parts.push(clean(rendered), "");
    }
    payloadText = `${parts.join("\n").trimEnd()}\n`;
  }
  const bytes = Buffer.byteLength(payloadText, "utf8");
  if (bytes > EXPORT_MAX_BYTES) {
    throw jsonRpcError(ERROR_CODES.invalid_params, `export is ${bytes} bytes, over the 50 MiB limit`);
  }
  return payloadText;
}

export async function streamSessionExport(
  deps: ExportDeps,
  sessionId: string,
  format: "markdown" | "jsonl",
  exportId: string,
  payloadText: string,
): Promise<number> {
  const chunkSize = deps.chunkSize ?? EXPORT_CHUNK_SIZE;
  const chunks: string[] = [];
  for (let i = 0; i < payloadText.length; i += chunkSize) {
    chunks.push(payloadText.slice(i, i + chunkSize));
  }
  let prevYield = Date.now();
  for (let i = 0; i < chunks.length; i++) {
    if (deps.isClosed()) return 0;
    deps.send("export.chunk", { sessionId, exportId, chunk: chunks[i], index: i });
    if (deps.bufferedBytes !== undefined) {
      const deadline = Date.now() + (deps.stallTimeoutMs ?? EXPORT_STALL_TIMEOUT_MS);
      while (!deps.isClosed() && deps.bufferedBytes() > EXPORT_HIGH_WATER_BYTES) {
        if (Date.now() > deadline) return 0;
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
      const now = Date.now();
      if ((i & 63) === 0 && now !== prevYield) {
        prevYield = now;
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    } else {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  if (deps.isClosed()) return 0;
  deps.send("export.done", { sessionId, exportId, chunks: chunks.length });
  appendEvent(
    deps.db,
    sessionId,
    "session.exported",
    { exportId, format, chunks: chunks.length, bytes: Buffer.byteLength(payloadText, "utf8") },
    { actor: "kernel" },
  );
  return chunks.length;
}
