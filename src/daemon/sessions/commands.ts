import { appendEvent, readRun, scrubSecrets } from "../../core/event-log.ts";
import { projectEvents } from "../project.ts";
import { rollbackToCheckpoint } from "../../core/checkpoints.ts";
import { restoreSessionToCheckpoint } from "../../core/store/user-restore.ts";
import { formatFlags, HONESTY_SENTENCE, type IrreversibleFlag } from "../../core/irreversible-flags.ts";

export interface RewindReport {
  flags?: Pick<IrreversibleFlag, "kind" | "tool" | "seq" | "runId">[];
  honesty?: string;
}
import { restoreLaterRunWrites } from "./rewind-files.ts";
import { dropAuthorityOffPath } from "./rewind-authority.ts";
import { sessionMaxTurn, sessionReviews, sessionTurnRuns, sessionUsage } from "../../core/session-projections.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import { listDetachedProcesses } from "../../tools/run_cmd/bg-store.ts";
import { listLiveBackgroundRecords } from "../../tools/run_cmd/background.ts";
import { jsonRpcError } from "./errors.ts";
import { requireSession, type SessionDeps } from "./turns.ts";
import { runPermissions } from "./permissions-view.ts";

export const SLASH_COMMANDS = [
  { name: "/compact", description: "Compact context at the start of the next turn", source: "builtin" as const },
  { name: "/rewind", description: "Restore files and cut transcript to a checkpoint: /rewind <checkpointId>", args: "<checkpointId>", source: "builtin" as const },
  { name: "/tasks", description: "List background tasks", source: "builtin" as const },
  { name: "/cost", description: "Show token and cost usage for this session", source: "builtin" as const },
  { name: "/permissions", description: "Show the effective permissions table for this session", source: "builtin" as const },
  { name: "/recap", description: "Recap the last turn", source: "builtin" as const },
  { name: "/btw", description: "Note text for the next turn: /btw <text>", args: "<text>", source: "builtin" as const },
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

export async function runRewind(
  deps: SessionDeps,
  sessionId: string,
  args: string,
  opts: { force?: boolean; humanApprovalId?: string; report?: RewindReport } = {},
): Promise<string> {
  const session = requireSession(deps, sessionId);
  if (session.turn) throw jsonRpcError(ERROR_CODES.invalid_state, "/rewind refused while a turn is running");
  if (!/^\d+$/.test(args)) throw jsonRpcError(ERROR_CODES.invalid_params, "/rewind needs a checkpoint id: /rewind <checkpointId>");
  const checkpointId = Number(args);
  const ckpt = deps.db
    .query("SELECT run_id, event_id FROM checkpoints WHERE id = ?")
    .get(checkpointId) as { run_id: string; event_id: number } | null;
  if (!ckpt) throw jsonRpcError(ERROR_CODES.invalid_params, `unknown checkpoint: ${args}`);
  if (!deps.sessions.runIds(sessionId).includes(ckpt.run_id)) {
    throw jsonRpcError(ERROR_CODES.invalid_params, `checkpoint ${args} is not in session ${sessionId}`);
  }
  const journaled = await restoreSessionToCheckpoint(deps.db, sessionId, checkpointId, {
    projectRoot: session.projectRoot,
    stateDir: deps.stateDir,
    ...(opts.force !== undefined ? { force: opts.force } : {}),
    ...(opts.humanApprovalId !== undefined ? { humanApprovalId: opts.humanApprovalId } : {}),
  });
  if (journaled !== null) {
    if (!journaled.ok) {
      throw jsonRpcError(ERROR_CODES.invalid_state, `Rewind blocked: ${journaled.reason ?? "unknown reason"}`);
    }
    const lines = [`Rewound to checkpoint ${checkpointId}: restored ${journaled.restoredPaths?.length ?? 0} file(s).`];
    if ((journaled.notRestored ?? []).length > 0) lines.push(`Not restored: ${journaled.notRestored!.join(", ")}`);
    for (const line of journaled.compensationLines ?? []) lines.push(line);
    const flags = journaled.flags ?? [];
    if (flags.length > 0) {
      lines.push("Not undone:");
      for (const f of formatFlags(flags)) lines.push(`  ${f}`);
      lines.push(journaled.honesty ?? HONESTY_SENTENCE);
    }
    if (opts.report) {
      opts.report.flags = flags.map((f) => ({ kind: f.kind, tool: f.tool, seq: f.seq, runId: f.runId }));
      opts.report.honesty = journaled.honesty ?? HONESTY_SENTENCE;
    }
    dropAuthorityOffPath(deps.db, sessionId, session);
    return clean(lines.join("\n"));
  }
  const turns = sessionTurnRuns(deps.db, sessionId);
  const ckptTurn = turns.find((t) => t.runId === ckpt.run_id)?.turn ?? 0;
  const ckptEvent = deps.db.query("SELECT payload FROM events WHERE id = ?").get(ckpt.event_id) as { payload: string } | null;
  let manifestRef = "";
  try {
    manifestRef = (JSON.parse(ckptEvent?.payload ?? "{}") as { manifestRef?: unknown }).manifestRef as string;
  } catch {
    manifestRef = "";
  }
  const restored: string[] = [];
  const later = turns.filter((t) => t.turn > ckptTurn).sort((a, b) => b.turn - a.turn);
  for (const t of later) {
    const rows = deps.db
      .query("SELECT c.id, c.label, e.seq FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.run_id = ? ORDER BY c.id ASC")
      .all(t.runId) as { id: number; label: string | null; seq: number }[];
    const first = rows.find((r) => !(r.label ?? "").startsWith("PRE_RESTORE_")) ?? null;
    if (first) {
      const step = await rollbackToCheckpoint(deps.db, t.runId, first.id, {
        projectRoot: session.projectRoot,
        stateDir: deps.stateDir,
      });
      if (!step.ok) {
        throw jsonRpcError(
          ERROR_CODES.invalid_state,
          `Rewind blocked: ${step.reason ?? "unknown reason"}. Files restored before the block stay restored.`,
        );
      }
      restored.push(...(step.restoredPaths ?? []));
    }
    try {
      restored.push(
        ...restoreLaterRunWrites({
          db: deps.db,
          runId: t.runId,
          manifestRef,
          stateDir: deps.stateDir,
          ...(first ? { untilSeq: first.seq } : {}),
        }),
      );
    } catch (err) {
      throw jsonRpcError(
        ERROR_CODES.invalid_state,
        `Rewind blocked: ${(err as Error).message}. Files restored before the block stay restored.`,
      );
    }
  }
  const rolled = await rollbackToCheckpoint(deps.db, ckpt.run_id, checkpointId, {
    projectRoot: session.projectRoot,
    stateDir: deps.stateDir,
  });
  if (!rolled.ok) {
    throw jsonRpcError(
      ERROR_CODES.invalid_state,
      `Rewind blocked: ${rolled.reason ?? "unknown reason"}. Files restored before the block stay restored.`,
    );
  }
  restored.push(...(rolled.restoredPaths ?? []));
  const ckptSeq = deps.db.query("SELECT seq FROM events WHERE id = ?").get(ckpt.event_id) as { seq: number } | null;
  const cutSeq = ckptSeq?.seq ?? -1;
  appendEvent(
    deps.db,
    sessionId,
    "session.rewound",
    { checkpointId, runId: ckpt.run_id, cutSeq, restoredPaths: restored },
    { actor: "kernel" },
  );
  dropAuthorityOffPath(deps.db, sessionId, session);
  return clean(`Rewound to checkpoint ${checkpointId}: restored ${restored.length} file(s).`);
}

function runTasks(deps: SessionDeps, sessionId: string): string {
  const ids = new Set(deps.sessions.runIds(sessionId));
  const seen = new Set<string>();
  const procs = [
    ...listDetachedProcesses(deps.stateDir),
    ...listLiveBackgroundRecords().filter((r) => r.background === "run"),
  ].filter((p) => {
    if (!ids.has(p.runId) || seen.has(p.handle)) return false;
    seen.add(p.handle);
    return true;
  });
  if (procs.length === 0) return "No background tasks.";
  const lines = procs.map(
    (p) => `- ${p.handle} (pid ${p.pid ?? "?"}) ${p.command} in ${p.cwd} started ${new Date(p.startedAtMs).toISOString()}`,
  );
  return clean(`Background tasks (${procs.length}):\n${lines.join("\n")}`);
}

function runCost(deps: SessionDeps, sessionId: string): string {
  requireSession(deps, sessionId);
  const u = sessionUsage(deps.db, sessionId);
  const base = `Tokens ${u.input} in${cachedPart(u.input, u.cached)} / ${u.output} out (${u.input + u.output} total); cost $${u.cost.toFixed(6)} USD.`;
  const r = sessionReviews(deps.db, sessionId);
  if (r.count <= 0) return base;
  return `${base}\nreviews: ${r.count} (${r.cached} cached), ${r.input} in / ${r.output} out tokens.`;
}

export function cachedPart(input: number, cached: number): string {
  if (cached <= 0) return "";
  if (cached > input) return ` (+${cached} cached)`;
  return ` (${cached} cached, ${input - cached} new)`;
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
  if (session.turn && name !== "rewind") throw jsonRpcError(ERROR_CODES.invalid_state, `/${name} refused while a turn is running`);
  let out: string;
  switch (name) {
    case "compact": {
      if (sessionMaxTurn(deps.db, sessionId) === 0) {
        throw jsonRpcError(ERROR_CODES.invalid_state, "no turns to compact yet");
      }
      appendEvent(deps.db, sessionId, "session.compact_requested", {}, { actor: "kernel" });
      deps.sessions.get(sessionId);
      out = "Compaction scheduled for the start of the next turn.";
      break;
    }
    case "rewind": {
      if (args.length === 0) throw jsonRpcError(ERROR_CODES.invalid_params, "/rewind needs a checkpoint id: /rewind <checkpointId>");
      out = await runRewind(deps, sessionId, args.split(/\s+/)[0]!);
      break;
    }
    case "tasks": {
      out = runTasks(deps, sessionId);
      break;
    }
    case "cost": {
      out = runCost(deps, sessionId);
      break;
    }
    case "permissions": {
      if (args !== "" && args !== "all") {
        throw jsonRpcError(ERROR_CODES.invalid_params, "usage: /permissions [all]");
      }
      out = runPermissions(deps, sessionId, args === "all");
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
