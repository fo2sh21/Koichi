import { appendEvent, readRun, scrubSecrets } from "../../core/event-log.ts";
import { actingProgram, countsAsPerson } from "../../core/person.ts";
import { askIdAtPause, askIdBeforeRow } from "../ask-id.ts";
import { projectEvents } from "../project.ts";
import { runRewind } from "./rewind-command.ts";
export { runRewind, type RewindReport } from "./rewind-command.ts";
import { sessionMaxTurn, sessionReviews, sessionTurnRuns, sessionUsage } from "../../core/session-projections.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import { listDetachedProcesses } from "../../tools/run_cmd/bg-store.ts";
import { listLiveBackgroundRecords } from "../../tools/run_cmd/background.ts";
import { jsonRpcError } from "./errors.ts";
import { assertNotBusy, requireSession, type SessionDeps } from "./turns.ts";
import { waitProjectSettleJanitors } from "./hook-turns.ts";
import { listHeld } from "./held.ts";
import { runPermissions } from "./permissions-view.ts";
import { promptOrigin } from "./provenance.ts";
import { GRAPH_COMMAND, runGraphCommand } from "./graph-command.ts";
import { isLedgerCommand, LEDGER_COMMANDS, runLedgerCommand } from "./ledger-commands.ts";
import { resolveSkillCall, type SkillCall } from "./skill-command.ts";
import type { ConnectionContext } from "../connection.ts";

const LEDGER_WRITE_COMMANDS: ReadonlySet<string> = new Set(["rule", "decide", "retire"]);

function requireLedgerApproval(ctx: Pick<ConnectionContext, "client"> | undefined, name: string): void {
  if (ctx?.client && !ctx.client.scopes.includes("approve")) {
    throw jsonRpcError(ERROR_CODES.forbidden_scope, `/${name} requires scope "approve"`);
  }
  if (ctx?.client && !countsAsPerson(ctx.client)) {
    throw jsonRpcError(ERROR_CODES.forbidden_scope, `only a human client can run /${name}`);
  }
}

export const SLASH_COMMANDS = [
  { name: "/compact", description: "Compact context at the start of the next turn", source: "builtin" as const },
  { name: "/rewind", description: "Restore files and cut transcript to a checkpoint: /rewind <checkpointId> [both|conversation|files]", args: "<checkpointId> [both|conversation|files]", source: "builtin" as const },
  { name: "/tasks", description: "List background tasks", source: "builtin" as const },
  { name: "/cost", description: "Show token and cost usage for this session", source: "builtin" as const },
  { name: "/permissions", description: "Show the effective permissions table for this session", source: "builtin" as const },
  { name: "/recap", description: "Recap the last turn", source: "builtin" as const },
  { name: "/btw", description: "Note text for the next turn: /btw <text>", args: "<text>", source: "builtin" as const },
  GRAPH_COMMAND,
  ...LEDGER_COMMANDS,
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
      for (const item of projectEvents(e, {
        pauseAskIdFor: (runId, pauseEventId, proposalId) =>
          askIdAtPause(deps.db, runId, pauseEventId) ?? (proposalId !== null ? `p${proposalId}` : `e${pauseEventId}`),
        pausedAskBefore: (runId, rowId) => askIdBeforeRow(deps.db, runId, rowId),
      })) {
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
  const held = listHeld(deps, { sessionId }).held;
  if (held.length > 0) lines.push(`Held calls: ${held.map((h) => `${h.heldId} ${h.title} (${h.state})`).join(", ")}`);
  const u = sessionUsage(deps.db, sessionId);
  lines.push(`Cost: ${u.input} in / ${u.output} out, $${u.cost.toFixed(6)} USD.`);
  return clean(lines.join("\n"));
}

export async function handleSlashCommand(
  deps: SessionDeps,
  sessionId: string,
  text: string,
  ctx?: Pick<ConnectionContext, "client">,
): Promise<{ name: string; text: string; skillCall?: SkillCall }> {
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
      const [id, how] = args.split(/\s+/);
      if (how !== undefined && how !== "conversation" && how !== "files" && how !== "both") {
        throw jsonRpcError(ERROR_CODES.invalid_params, "/rewind <checkpointId> [both|conversation|files]");
      }
      await waitProjectSettleJanitors(deps.sessions, requireSession(deps, sessionId).projectRoot);
      out = await runRewind(deps, sessionId, id ?? "", how ? { mode: how } : {});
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
      const program = actingProgram(ctx?.client);
      requireSession(deps, sessionId).btwNotes.push({ text: args, origin: promptOrigin(ctx), ...(program !== undefined ? { program } : {}) });
      out = "Noted for the next turn.";
      break;
    }
    case "graph": {
      out = await runGraphCommand(deps, sessionId, args, ctx);
      break;
    }
    default:
      if (!isLedgerCommand(name)) {
        assertNotBusy(session);
        const skillCall = resolveSkillCall(deps, session, name, args, ctx);
        return { name: `/${name}`, text: "", skillCall };
      }
      if (LEDGER_WRITE_COMMANDS.has(name)) requireLedgerApproval(ctx, name);
      const program = actingProgram(ctx?.client);
      out = runLedgerCommand(deps.db, sessionId, name, args, {
        projectRoot: session.projectRoot,
        stateDir: deps.stateDir,
        ...(program !== undefined ? { program } : {}),
      });
  }
  const program = actingProgram(ctx?.client);
  appendEvent(
    deps.db,
    sessionId,
    "command.output",
    { name: `/${name}`, text: out, ...(program !== undefined ? { program } : {}) },
    { actor: "kernel" },
  );
  return { name: `/${name}`, text: out };
}
