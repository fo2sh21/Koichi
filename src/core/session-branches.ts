import { readDbBlob } from "./db-blobs.ts";
import type { SqlDb as Database } from "./sqlite.ts";

export interface BranchSpan {
  runId: string;
  turn: number;
  afterSeq?: number;
  untilSeq?: number;
}

export interface BranchVerdict {
  ok: boolean;
  label: string;
  summary?: string;
}

export interface SessionBranch {
  id: number;
  active: boolean;
  forkPoint: { checkpointId: number | null; runId: string; cutSeq: number } | null;
  abandonedAtSeq: number | null;
  spans: BranchSpan[];
  tokens: { input: number; output: number };
  costUsd: number;
  prompt: string | null;
  verdict: BranchVerdict | null;
}

interface Cut {
  seq: number;
  checkpointId: number | null;
  runId: string;
  cutSeq: number;
}

const TERMINAL_FAILED = new Set(["run.failed", "run.done_unverified"]);

function controlEvents(db: Database, sessionId: string): { seq: number; kind: string; payload: string }[] {
  return db
    .query(
      "SELECT seq, kind, payload FROM events WHERE run_id = ? AND actor = 'kernel' AND kind IN ('session.turn_started', 'session.rewound') ORDER BY seq ASC",
    )
    .all(sessionId) as { seq: number; kind: string; payload: string }[];
}

function parseObj(payload: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(payload) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function inSpan(seq: number, s: BranchSpan): boolean {
  return (s.afterSeq === undefined || seq > s.afterSeq) && (s.untilSeq === undefined || seq <= s.untilSeq);
}

function spanEvents(db: Database, s: BranchSpan, kinds: readonly string[]): { seq: number; kind: string; payload: string }[] {
  const marks = kinds.map(() => "?").join(",");
  return (
    db
      .query(`SELECT seq, kind, payload FROM events WHERE run_id = ? AND kind IN (${marks}) ORDER BY seq ASC`)
      .all(s.runId, ...kinds) as { seq: number; kind: string; payload: string }[]
  ).filter((e) => inSpan(e.seq, s));
}

function spanUsage(db: Database, s: BranchSpan): { input: number; output: number; cost: number } {
  const row = db
    .query(
      "SELECT COALESCE(SUM(tokens_in), 0) AS i, COALESCE(SUM(tokens_out), 0) AS o, COALESCE(SUM(cost_usd), 0) AS c FROM events WHERE run_id = ? AND seq > ? AND seq <= ?",
    )
    .get(s.runId, s.afterSeq ?? -1, s.untilSeq ?? Number.MAX_SAFE_INTEGER) as { i: number | null; o: number | null; c: number | null };
  return { input: row.i ?? 0, output: row.o ?? 0, cost: row.c ?? 0 };
}

function spanPrompt(db: Database, s: BranchSpan): string | null {
  const handover = db
    .query("SELECT seq FROM events WHERE run_id = ? AND kind = 'session.handover' ORDER BY seq ASC LIMIT 1")
    .get(s.runId) as { seq: number } | null;
  for (const e of spanEvents(db, s, ["transcript.append"])) {
    if (handover !== null && e.seq < handover.seq) continue;
    const items = parseObj(e.payload)?.items;
    if (!Array.isArray(items)) continue;
    for (const m of items) {
      const meta = m as { itemKind?: unknown; blobRef?: unknown };
      if (meta.itemKind !== "user_text" || typeof meta.blobRef !== "string") continue;
      try {
        const item = JSON.parse(readDbBlob(db, meta.blobRef).toString("utf8")) as { kind?: unknown; text?: unknown };
        if (item.kind === "user_text" && typeof item.text === "string" && item.text.trim() !== "") return item.text.trim();
      } catch {}
    }
  }
  return null;
}

function spanVerdict(db: Database, s: BranchSpan): BranchVerdict | null {
  let verdict: BranchVerdict | null = null;
  const ckpts = (
    db
      .query("SELECT c.verifier, e.seq FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.run_id = ? AND c.verifier IS NOT NULL")
      .all(s.runId) as { verifier: string; seq: number }[]
  ).filter((r) => inSpan(r.seq, s));
  const found: { seq: number; v: BranchVerdict }[] = [];
  for (const r of ckpts) {
    const v = parseObj(r.verifier);
    if (!v || typeof v.ok !== "boolean") continue;
    const label = typeof v.label === "string" ? v.label : v.ok ? "PASS" : "FAIL";
    found.push({ seq: r.seq, v: { ok: v.ok, label, ...(typeof v.command === "string" ? { summary: v.command } : {}) } });
  }
  for (const e of spanEvents(db, s, ["verifier.failed", "verifier.passed", "run.failed", "run.done_unverified"])) {
    const p = parseObj(e.payload) ?? {};
    const reason = typeof p.reason === "string" ? p.reason : undefined;
    if (e.kind === "verifier.passed") found.push({ seq: e.seq, v: { ok: true, label: "PASS" } });
    else if (e.kind === "verifier.failed") found.push({ seq: e.seq, v: { ok: false, label: "FAIL", ...(reason ? { summary: reason } : {}) } });
    else if (TERMINAL_FAILED.has(e.kind)) found.push({ seq: e.seq, v: { ok: false, label: e.kind === "run.failed" ? "RUN_FAILED" : "UNVERIFIED", ...(reason ? { summary: reason } : {}) } });
  }
  for (const f of found.sort((a, b) => a.seq - b.seq)) verdict = f.v;
  return verdict;
}

function summarize(db: Database, b: Omit<SessionBranch, "tokens" | "costUsd" | "prompt" | "verdict">): SessionBranch {
  let input = 0;
  let output = 0;
  let cost = 0;
  let prompt: string | null = null;
  let verdict: BranchVerdict | null = null;
  for (const s of b.spans) {
    const u = spanUsage(db, s);
    input += u.input;
    output += u.output;
    cost += u.cost;
    prompt ??= spanPrompt(db, s);
    verdict = spanVerdict(db, s) ?? verdict;
  }
  return { ...b, tokens: { input, output }, costUsd: cost, prompt, verdict };
}

function parseCut(seq: number, payload: string): Cut | null {
  const p = parseObj(payload);
  if (!p || typeof p.runId !== "string" || typeof p.cutSeq !== "number") return null;
  if (p.mode === "files") return null;
  const id = typeof p.checkpointId === "number" ? p.checkpointId : Number(p.checkpointId);
  return { seq, runId: p.runId, cutSeq: p.cutSeq, checkpointId: Number.isFinite(id) ? id : null };
}

function abandonedBy(path: readonly BranchSpan[], next: readonly BranchSpan[], cut: Cut): BranchSpan[] {
  const kept = new Set(next.map((s) => s.runId));
  const out: BranchSpan[] = [];
  for (const s of path) {
    if (s.runId === cut.runId) {
      if (s.untilSeq !== undefined && s.untilSeq <= cut.cutSeq) continue;
      out.push({ ...s, afterSeq: Math.max(cut.cutSeq, s.afterSeq ?? -1) });
    } else if (!kept.has(s.runId)) out.push({ ...s });
  }
  return out;
}

export function sessionBranches(db: Database, sessionId: string): SessionBranch[] {
  let path: BranchSpan[] = [];
  const lineage = new Map<string, BranchSpan[]>();
  const abandoned: Omit<SessionBranch, "tokens" | "costUsd" | "prompt" | "verdict">[] = [];
  let forkPoint: SessionBranch["forkPoint"] = null;
  for (const e of controlEvents(db, sessionId)) {
    if (e.kind === "session.turn_started") {
      const p = parseObj(e.payload);
      if (!p || typeof p.runId !== "string" || typeof p.turn !== "number" || p.fileOp === true) continue;
      path = [...path, { runId: p.runId, turn: p.turn }];
      lineage.set(p.runId, path);
      continue;
    }
    const cut = parseCut(e.seq, e.payload);
    if (!cut) continue;
    const base = lineage.get(cut.runId);
    if (!base) continue;
    const head = base[base.length - 1]!;
    const next = [...base.slice(0, -1), { ...head, untilSeq: Math.min(cut.cutSeq, head.untilSeq ?? Number.MAX_SAFE_INTEGER) }];
    const lost = abandonedBy(path, next, cut);
    if (lost.length > 0) {
      abandoned.push({
        id: abandoned.length + 1,
        active: false,
        forkPoint: { checkpointId: cut.checkpointId, runId: cut.runId, cutSeq: cut.cutSeq },
        abandonedAtSeq: cut.seq,
        spans: lost,
      });
    }
    path = next;
    forkPoint = { checkpointId: cut.checkpointId, runId: cut.runId, cutSeq: cut.cutSeq };
  }
  const active = { id: 0, active: true, forkPoint, abandonedAtSeq: null, spans: path };
  return [summarize(db, active), ...abandoned.map((b) => summarize(db, b))];
}
