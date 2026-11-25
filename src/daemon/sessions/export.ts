import { appendEvent, readRun, type LogEvent } from "../../core/event-log.ts";
import { readDbBlob } from "../../core/db-blobs.ts";
import { decodeTranscriptItem } from "../../core/transcript.ts";
import { projectedSession, sessionTurnRuns, sessionUsage } from "../../core/session-projections.ts";
import type { SqlDb } from "../../core/sqlite.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import type { EventItem } from "../../protocol/events.ts";
import { projectEvents } from "../project.ts";
import { jsonRpcError } from "./errors.ts";
import { clean, itemText, renderMarkdown } from "./export-render.ts";

export const EXPORT_MAX_BYTES = 50 * 1024 * 1024;
const EXPORT_CHUNK_SIZE = 64 * 1024;

function loadBlob(db: SqlDb): (ref: string) => unknown {
  return (ref: string) => {
    try {
      return decodeTranscriptItem(readDbBlob(db, ref).toString("utf8"));
    } catch {
      return null;
    }
  };
}

function dedupedPayload(seen: Set<string>, payload: unknown): Record<string, unknown> | null {
  if (typeof payload !== "object" || payload === null) return null;
  const items = (payload as Record<string, unknown>)["items"];
  if (!Array.isArray(items)) return null;
  const kept: unknown[] = [];
  for (const meta of items) {
    if (typeof meta !== "object" || meta === null) continue;
    const ref = (meta as Record<string, unknown>)["blobRef"];
    if (typeof ref !== "string") continue;
    if (seen.has(ref)) continue;
    seen.add(ref);
    kept.push(meta);
  }
  return { items: kept };
}

interface ExportSegment {
  runId: string;
  seq: number;
  at: string;
  item: EventItem;
}

export interface ExportDeps {
  db: SqlDb;
  send: (method: string, params: unknown) => void;
  isClosed: () => boolean;
}

export async function runSessionExport(
  deps: ExportDeps,
  sessionId: string,
  format: "markdown" | "jsonl",
): Promise<{ exportId: string; chunks: number }> {
  const session = projectedSession(deps.db, sessionId);
  if (!session) {
    throw jsonRpcError(ERROR_CODES.not_found, `unknown session: ${sessionId}`);
  }
  const turnRuns = sessionTurnRuns(deps.db, sessionId);
  const runIds = [sessionId, ...turnRuns.map((t) => t.runId)];
  const turnOf = new Map<string, number>();
  for (const t of turnRuns) turnOf.set(t.runId, t.turn);
  const snapshot: { runId: string; events: LogEvent[] }[] = runIds.map((runId) => {
    try {
      return { runId, events: readRun(deps.db, runId) };
    } catch {
      return { runId, events: [] };
    }
  });

  const seen = new Set<string>();
  const load = loadBlob(deps.db);
  const segments: ExportSegment[] = [];
  const statuses = new Map<string, string>();
  for (const { runId, events } of snapshot) {
    for (const row of events) {
      if (
        row.kind === "run.completed" ||
        row.kind === "run.failed" ||
        row.kind === "run.done_unverified" ||
        row.kind === "run.interrupted"
      ) {
        statuses.set(runId, row.kind.slice("run.".length));
        continue;
      }
      if (row.kind !== "transcript.append" && row.kind !== "command.output") continue;
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload);
      } catch {
        continue;
      }
      let projected: EventItem[];
      if (row.kind === "transcript.append") {
        const filtered = dedupedPayload(seen, payload);
        if (!filtered || (filtered["items"] as unknown[]).length === 0) continue;
        const shaped: LogEvent = { ...row, payload: JSON.stringify(filtered) };
        try {
          projected = projectEvents(shaped, { loadBlob: load });
        } catch {
          continue;
        }
      } else {
        try {
          projected = projectEvents(row, { loadBlob: load });
        } catch {
          continue;
        }
      }
      for (const item of projected) segments.push({ runId, seq: row.seq, at: row.ts, item });
    }
  }

  let payloadText: string;
  if (format === "jsonl") {
    const lines: string[] = [];
    const maxRow = deps.db.query(`SELECT MAX(id) AS id FROM events WHERE run_id IN (${runIds.map(() => "?").join(",")})`).get(...runIds) as {
      id: number | null;
    };
    lines.push(JSON.stringify({ v: 1, sessionId, session, exportedAt: maxRow.id ?? 0 }));
    for (const seg of segments) {
      const text = itemText(seg.item);
      const record: Record<string, unknown> = { seq: seg.seq, kind: seg.item.type, at: seg.at, runId: seg.runId };
      if (text !== null) record["text"] = clean(text);
      lines.push(JSON.stringify(record));
    }
    payloadText = lines.length > 0 ? `${lines.join("\n")}\n` : "";
  } else {
    const parts: string[] = [`# Session ${sessionId}`, ""];
    const usage = sessionUsage(deps.db, sessionId);
    parts.push(
      `mode: ${session.mode}; model: ${session.model ?? "default"}; turns: ${turnRuns.length}; tokens: ${usage.input} in / ${usage.output} out; cost: $${usage.cost.toFixed(6)} USD`,
      "",
    );
    let currentRun: string | null = null;
    for (const seg of segments) {
      if (seg.runId !== currentRun) {
        currentRun = seg.runId;
        const turn = turnOf.get(seg.runId);
        if (turn === undefined) {
          parts.push("## Session notes", "");
        } else {
          const status = statuses.get(seg.runId);
          parts.push(`## Turn ${turn}${status ? ` (${status})` : ""}`, "");
        }
      }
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
  const exportId = `export-${Date.now().toString(36)}`;
  const chunks: string[] = [];
  for (let i = 0; i < payloadText.length; i += EXPORT_CHUNK_SIZE) {
    chunks.push(payloadText.slice(i, i + EXPORT_CHUNK_SIZE));
  }
  for (let i = 0; i < chunks.length; i++) {
    if (deps.isClosed()) break;
    deps.send("export.chunk", { sessionId, exportId, chunk: chunks[i], index: i });
  }
  if (deps.isClosed()) {
    return { exportId, chunks: 0 };
  }
  deps.send("export.done", { sessionId, exportId, chunks: chunks.length });
  appendEvent(
    deps.db,
    sessionId,
    "session.exported",
    { exportId, format, chunks: chunks.length, bytes },
    { actor: "kernel" },
  );
  return { exportId, chunks: chunks.length };
}
