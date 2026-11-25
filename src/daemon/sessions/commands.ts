import { appendEvent, readRun, scrubSecrets } from "../../core/event-log.ts";
import { projectedTranscript } from "../../core/projections.ts";
import { projectEvents } from "../project.ts";
import { rollbackToCheckpoint } from "../../core/checkpoints.ts";
import { rewriteTranscript, type TranscriptRef } from "../../core/transcript.ts";
import { sessionMaxTurn, sessionTurnRuns, sessionUsage } from "../../core/session-projections.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import { listDetachedProcesses } from "../../tools/run_cmd/bg-store.ts";
import { jsonRpcError } from "./errors.ts";
import { requireSession, type SessionDeps } from "./turns.ts";

export const SLASH_COMMANDS = [
  { name: "/compact", description: "Compact context at the start of the next turn", source: "builtin" as const },
  { name: "/rewind", description: "Restore files and cut transcript to a checkpoint: /rewind <checkpointId>", source: "builtin" as const },
  { name: "/tasks", description: "List background tasks", source: "builtin" as const },
  { name: "/cost", description: "Show token and cost usage for this session", source: "builtin" as const },
  { name: "/recap", description: "Recap the last turn", source: "builtin" as const },
  { name: "/btw", description: "Note text for the next turn: /btw <text>", source: "builtin" as const },
];

export function isSlashCommand(text: string): boolean {
  return text.startsWith("/");
}

function parseSlash(text: string): { name: string; args: string } {
  const body = text.slice(1);
  const sp = body.search(/\s/);
  if (sp < 0) return { name: body, args: "" };
  return { name: body.slice(0, sp), args: body.slice(sp + 1).trim() };
}

function clean(text: string): string {
  return String(scrubSecrets(text) ?? "");
}

function liveRefs(db: Database, runId: string, afterSeq: number): TranscriptRef[] {
  const out: TranscriptRef[] = [];
  for (const r of projectedTranscript(db, runId)) {
    if (r.superseded_by === null && r.seq > afterSeq) out.push({ seq: r.seq, idx: r.idx });
  }
  return out;
}

export async function runRewind(deps: SessionDeps, sessionId: string, args: string): Promise<string> {
  if (!/^\d+$/.test(args)) throw jsonRpcError(ERROR_CODES.invalid_params, "/rewind needs a checkpoint id: /rewind <checkpointId>");
  const checkpointId = Number(args);
  const ckpt = deps.db
    .query("SELECT run_id, event_id FROM checkpoints WHERE id = ?")
    .get(checkpointId) as { run_id: string; event_id: number } | null;
  if (!ckpt) throw jsonRpcError(ERROR_CODES.invalid_params, `unknown checkpoint: ${args}`);
  const session = requireSession(deps, sessionId);
  if (!deps.sessions.runIds(sessionId).includes(ckpt.run_id)) {
    throw jsonRpcError(ERROR_CODES.invalid_params, `checkpoint ${args} is not in session ${sessionId}`);
  }
  const rolled = await rollbackToCheckpoint(deps.db, ckpt.run_id, checkpointId, {
    projectRoot: session.projectRoot,
    stateDir: deps.stateDir,
  });
  if (!rolled.ok) return clean(`Rewind blocked: ${rolled.reason ?? "unknown reason"}. Files and transcript left untouched.`);
  const ckptSeq = deps.db.query("SELECT seq FROM events WHERE id = ?").get(ckpt.event_id) as { seq: number } | null;
  const afterSeq = ckptSeq?.seq ?? -1;
  const turns = sessionTurnRuns(deps.db, sessionId);
  const ckptTurn = turns.find((t) => t.runId === ckpt.run_id)?.turn ?? 0;
  const cutInCheckpoint = liveRefs(deps.db, ckpt.run_id, afterSeq);
  if (cutInCheckpoint.length > 0) {
    rewriteTranscript(deps.db, ckpt.run_id, {
      kind: "supersede",
      reason: `rewound to checkpoint ${checkpointId}`,
      supersedes: cutInCheckpoint,
      entries: [],
    });
  }
  let cutRuns = 0;
  for (const t of turns) {
    if (t.turn <= ckptTurn) continue;
    const refs = liveRefs(deps.db, t.runId, -1);
    if (refs.length === 0) continue;
    rewriteTranscript(deps.db, t.runId, {
      kind: "supersede",
      reason: `rewound to checkpoint ${checkpointId}`,
      supersedes: refs,
      entries: [],
    });
    cutRuns++;
  }
  const restored = rolled.restoredPaths?.length ?? 0;
  appendEvent(
    deps.db,
    sessionId,
    "session.rewound",
    { checkpointId, runId: ckpt.run_id, restoredPaths: rolled.restoredPaths ?? [] },
    { actor: "kernel" },
  );
  return clean(`Rewound to checkpoint ${checkpointId}: restored ${restored} file(s), cut transcript in ${cutRuns + 1} run(s).`);
}

function runTasks(deps: SessionDeps): string {
  const procs = listDetachedProcesses(deps.stateDir);
  if (procs.length === 0) return "No background tasks.";
  const lines = procs.map(
    (p) => `- ${p.handle} (pid ${p.pid ?? "?"}) ${p.command} in ${p.cwd} started ${new Date(p.startedAtMs).toISOString()}`,
  );
  return clean(`Background tasks (${procs.length}):\n${lines.join("\n")}`);
}

function runCost(deps: SessionDeps, sessionId: string): string {
  requireSession(deps, sessionId);
  const u = sessionUsage(deps.db, sessionId);
  return `Tokens ${u.input} in / ${u.output} out (${u.input + u.output} total); cost $${u.cost.toFixed(6)} USD.`;
}

const TERMINAL_RUN = new Set(["run.completed", "run.failed", "run.done_unverified", "run.interrupted"]);

function runRecap(deps: SessionDeps, sessionId: string): string {
  requireSession(deps, sessionId);
  const turns = sessionTurnRuns(deps.db, sessionId);
  if (turns.length === 0) return "No turns yet.";
  const turnLines: string[] = [];
  const toolCounts = new Map<string, number>();
  const editTotals = new Map<string, { added: number; removed: number }>();
  const opened = new Map<string, string>();
  const resolved = new Set<string>();
  for (const t of turns) {
    let status = "unknown";
    for (const e of readRun(deps.db, t.runId)) {
      if (TERMINAL_RUN.has(e.kind)) status = e.kind.slice("run.".length);
      for (const item of projectEvents(e)) {
        if (item.type === "tool_call") {
          toolCounts.set(item.tool, (toolCounts.get(item.tool) ?? 0) + 1);
        } else if (item.type === "tool_result" && item.edit) {
          const cur = editTotals.get(item.edit.path) ?? { added: 0, removed: 0 };
          cur.added += item.edit.added;
          cur.removed += item.edit.removed;
          editTotals.set(item.edit.path, cur);
        } else if (item.type === "ask.opened") {
          opened.set(item.askId, item.kind);
        } else if (item.type === "ask.resolved") {
          resolved.add(item.askId);
        }
      }
    }
    turnLines.push(`Turn ${t.turn} (${t.runId}): ${status}`);
  }
  const lines = [...turnLines];
  lines.push(toolCounts.size === 0 ? "Tools: none" : `Tools: ${[...toolCounts.entries()].map(([t, n]) => `${t} x${n}`).join(", ")}`);
  lines.push(
    editTotals.size === 0
      ? "Edits: none"
      : `Edits: ${[...editTotals.entries()].map(([p, c]) => `${p} +${c.added} -${c.removed}`).join(", ")}`,
  );
  const open = [...opened.entries()].filter(([id]) => !resolved.has(id));
  lines.push(open.length === 0 ? "Open asks: none" : `Open asks: ${open.map(([id, k]) => `${id} (${k})`).join(", ")}`);
  const u = sessionUsage(deps.db, sessionId);
  lines.push(`Cost: ${u.input} in / ${u.output} out, $${u.cost.toFixed(6)} USD.`);
  return clean(lines.join("\n"));
}

export async function handleSlashCommand(deps: SessionDeps, sessionId: string, text: string): Promise<{ name: string; text: string }> {
  const session = requireSession(deps, sessionId);
  const { name, args } = parseSlash(text);
  if (session.turn) throw jsonRpcError(ERROR_CODES.invalid_state, `/${name} refused while a turn is running`);
  let out: string;
  switch (name) {
    case "compact": {
      if (sessionMaxTurn(deps.db, sessionId) === 0) {
        throw jsonRpcError(ERROR_CODES.invalid_state, "no turns to compact yet");
      }
      session.pendingCompact = true;
      out = "Compaction scheduled for the start of the next turn.";
      break;
    }
    case "rewind": {
      if (args.length === 0) throw jsonRpcError(ERROR_CODES.invalid_params, "/rewind needs a checkpoint id: /rewind <checkpointId>");
      out = await runRewind(deps, sessionId, args.split(/\s+/)[0]!);
      break;
    }
    case "tasks": {
      out = runTasks(deps);
      break;
    }
    case "cost": {
      out = runCost(deps, sessionId);
      break;
    }
    case "recap": {
      out = runRecap(deps, sessionId);
      break;
    }
    case "btw": {
      if (args.length === 0) throw jsonRpcError(ERROR_CODES.invalid_params, "/btw needs text: /btw <text>");
      requireSession(deps, sessionId).btwNotes.push(args);
      out = "Noted for the next turn.";
      break;
    }
    default:
      throw jsonRpcError(ERROR_CODES.invalid_params, `unknown command: /${name}`);
  }
  appendEvent(deps.db, sessionId, "command.output", { name: `/${name}`, text: out }, { actor: "kernel" });
  return { name: `/${name}`, text: out };
}
