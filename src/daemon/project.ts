import { argHash } from "../gateway/grants.ts";
import { scrubSecrets, type Actor, type LogEvent } from "../core/event-log.ts";
import { EventItem } from "../protocol/events.ts";

export interface ProjectOptions {
  loadBlob?: (ref: string) => unknown;
  proposalArgs?: (proposalEventId: number) => { tool: string; args: unknown } | null;
  pausedProposalBefore?: (runId: string, rowId: number) => number | null;
  pausedEventBefore?: (runId: string, rowId: number) => number | null;
}

function scrubText(value: unknown): string {
  if (typeof value !== "string") return "";
  const out = scrubSecrets(value);
  return typeof out === "string" ? out : "";
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

function firstLine(text: string): string {
  const idx = text.search(/\r|\n/);
  return (idx < 0 ? text : text.slice(0, idx)).trim();
}

function parsePayload(row: LogEvent): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(row.payload);
    if (typeof parsed === "object" && parsed !== null) return parsed as Record<string, unknown>;
    return null;
  } catch {
    return null;
  }
}

function strField(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" ? value : null;
}

function numField(payload: Record<string, unknown>, key: string): number | null {
  const value = payload[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function proposalItemId(row: LogEvent, payload: Record<string, unknown>): string {
  const proposalId = numField(payload, "proposalId");
  if (proposalId !== null && Number.isInteger(proposalId)) return String(proposalId);
  if (row.parent_id !== null) return String(row.parent_id);
  return String(row.id);
}

function askIdFor(row: LogEvent, payload: Record<string, unknown>): string {
  const proposalId = numField(payload, "proposalId");
  if (proposalId !== null && Number.isInteger(proposalId)) return `p${proposalId}`;
  if (row.parent_id !== null) return `p${row.parent_id}`;
  return `e${row.id}`;
}

function toolTitle(tool: string, args: unknown): string {
  if (tool === "run_cmd" && typeof args === "object" && args !== null) {
    const command = (args as Record<string, unknown>)["command"];
    if (typeof command === "string" && command.trim().length > 0) {
      return clip(firstLine(command) || tool, 1024);
    }
  }
  if (typeof args === "object" && args !== null) {
    const path = (args as Record<string, unknown>)["path"];
    if (typeof path === "string" && path.length > 0) return clip(path, 1024);
  }
  return tool;
}

function byFor(actor: Actor): { clientId: string; kind: "human" | "agent" } {
  if (actor === "user") return { clientId: "user", kind: "human" };
  return { clientId: actor, kind: "agent" };
}

function finish(item: unknown): EventItem | null {
  const checked = EventItem.safeParse(scrubSecrets(item));
  return checked.success ? checked.data : null;
}

function projectToolProposed(row: LogEvent, payload: Record<string, unknown>): EventItem | null {
  const tool = strField(payload, "tool");
  if (!tool) return null;
  const args = "args" in payload ? payload["args"] : {};
  return finish({
    type: "tool_call",
    turnId: row.run_id,
    itemId: String(row.id),
    tool: clip(tool, 256) || tool.slice(0, 1),
    title: toolTitle(tool, args),
    args: args ?? {},
  });
}

function outputText(payload: Record<string, unknown>): string {
  const output = payload["output"];
  if (typeof output === "string") return output;
  if (output === undefined || output === null) return "";
  try {
    return JSON.stringify(output);
  } catch {
    return "";
  }
}

function editCounts(payload: Record<string, unknown>): { path: string; added: number; removed: number } | null {
  const output = payload["output"];
  if (typeof output !== "object" || output === null) return null;
  const edit = (output as Record<string, unknown>)["edit"];
  if (typeof edit !== "object" || edit === null) return null;
  const rec = edit as Record<string, unknown>;
  const path = typeof rec["path"] === "string" ? clip(scrubText(rec["path"]), 4096) : "";
  const added = rec["added"];
  const removed = rec["removed"];
  if (!path || !Number.isInteger(added) || !Number.isInteger(removed) || (added as number) < 0 || (removed as number) < 0) return null;
  return { path, added: added as number, removed: removed as number };
}

function projectToolResult(row: LogEvent, payload: Record<string, unknown>): EventItem | null {
  const tool = strField(payload, "tool");
  if (!tool) return null;
  const ok = payload["ok"] === true;
  const text = scrubText(outputText(payload));
  const summary = clip(firstLine(text) || (ok ? "ok" : "error"), 4096);
  const clipped = clip(text, 65536);
  const item: Record<string, unknown> = {
    type: "tool_result",
    turnId: row.run_id,
    itemId: proposalItemId(row, payload),
    tool: clip(tool, 256),
    status: ok ? "ok" : "error",
    summary,
  };
  if (clipped.length > 0) item["output"] = clipped;
  if (clipped.length < text.length) item["truncated"] = true;
  const edit = editCounts(payload);
  if (edit) item["edit"] = edit;
  const exitCode = numField(payload, "exitCode");
  if (exitCode !== null && Number.isInteger(exitCode)) item["exitCode"] = exitCode;
  return finish(item);
}

function projectToolDenied(row: LogEvent, payload: Record<string, unknown>): EventItem | null {
  return finish({
    type: "ask.resolved",
    askId: askIdFor(row, payload),
    decision: "denied",
    by: byFor(row.actor),
  });
}

function projectToolApproved(row: LogEvent, payload: Record<string, unknown>): EventItem | null {
  if (strField(payload, "humanApprovalId") === null) return null;
  return finish({
    type: "ask.resolved",
    askId: askIdFor(row, payload),
    decision: "approved",
    by: byFor(row.actor),
  });
}

function projectRunPaused(row: LogEvent, payload: Record<string, unknown>, opts: ProjectOptions): EventItem | null {
  const reason = strField(payload, "reason") ?? "";
  if (reason === "awaiting-ask" || reason === "awaiting-amendment") {
    const unverified = payload["unverifiedEventIds"] ?? payload["pendingUnverifiedEventIds"];
    if (
      reason === "awaiting-ask" &&
      row.parent_id === null &&
      Array.isArray(unverified) &&
      unverified.some((id) => typeof id === "number")
    ) {
      const ids = (unverified as unknown[]).filter((id): id is number => typeof id === "number");
      return finish({
        type: "ask.opened",
        askId: askIdFor(row, payload),
        turnId: row.run_id,
        kind: "verification",
        title: clip(strField(payload, "question") ?? strField(payload, "why") ?? reason, 4096) || reason,
        argHash: argHash("verify", { unverifiedEventIds: ids }),
      });
    }
    const tool = strField(payload, "tool");
    const question = strField(payload, "question");
    const title = clip(question ?? strField(payload, "why") ?? reason, 4096) || reason;
    const item: Record<string, unknown> = {
      type: "ask.opened",
      askId: askIdFor(row, payload),
      turnId: row.run_id,
      kind: reason === "awaiting-amendment" ? "amendment" : tool === "ask_user" ? "ask_user" : "tool",
      title,
    };
    if (tool) item["tool"] = clip(tool, 256);
    if (row.parent_id !== null && typeof opts.proposalArgs === "function") {
      try {
        const proposal = opts.proposalArgs(row.parent_id);
        if (proposal) item["argHash"] = argHash(proposal.tool, proposal.args);
      } catch {}
    }
    const options = payload["options"];
    if (Array.isArray(options)) {
      const choices = options.filter((o): o is string => typeof o === "string").map((o) => clip(o, 1024)).slice(0, 64);
      if (choices.length > 0) item["choices"] = choices;
    }
    return finish(item);
  }
  return finish({
    type: "turn.ended",
    turnId: row.run_id,
    status: "paused",
    reason: clip(scrubText(reason) || "paused", 4096),
  });
}

function resolvedAskId(row: LogEvent, payload: Record<string, unknown>, opts: ProjectOptions): string {
  const direct = askIdFor(row, payload);
  if (!direct.startsWith("e")) return direct;
  if (typeof opts.pausedProposalBefore === "function") {
    try {
      const proposalId = opts.pausedProposalBefore(row.run_id, row.id);
      if (proposalId !== null) return `p${proposalId}`;
    } catch {}
  }
  if (typeof opts.pausedEventBefore === "function") {
    try {
      const pausedId = opts.pausedEventBefore(row.run_id, row.id);
      if (pausedId !== null) return `e${pausedId}`;
    } catch {}
  }
  return direct;
}

function projectAskResolved(row: LogEvent, payload: Record<string, unknown>, opts: ProjectOptions): EventItem | null {
  const askId = resolvedAskId(row, payload, opts);
  if (payload["denied"] === true) {
    return finish({ type: "ask.resolved", askId, decision: "denied", by: byFor(row.actor) });
  }
  if (strField(payload, "humanApprovalId") !== null) {
    return finish({ type: "ask.resolved", askId, decision: "approved", by: byFor(row.actor) });
  }
  if ("answer" in payload) {
    return finish({ type: "ask.resolved", askId, decision: "answered", by: byFor(row.actor) });
  }
  return null;
}

function projectRunTerminal(row: LogEvent, payload: Record<string, unknown>): EventItem | null {
  const reason = strField(payload, "reason") ?? strField(payload, "detail") ?? strField(payload, "summary");
  const status =
    row.kind === "run.completed"
      ? "succeeded"
      : row.kind === "run.failed"
        ? "failed"
        : row.kind === "run.interrupted"
          ? "interrupted"
          : "done_unverified";
  const item: Record<string, unknown> = { type: "turn.ended", turnId: row.run_id, status };
  if (reason) item["reason"] = clip(scrubText(reason), 4096);
  if (row.kind === "run.done_unverified") {
    const ids = payload["unverifiedEventIds"];
    if (Array.isArray(ids)) {
      const cursors = ids.filter((v): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0);
      if (cursors.length > 0) item["unverifiedEventIds"] = cursors;
    }
  }
  return finish(item);
}

function projectVerifier(row: LogEvent, payload: Record<string, unknown>): EventItem | null {
  const passed = row.kind === "verifier.passed";
  const detail = strField(payload, "reason") ?? strField(payload, "summary") ?? (passed ? "verified" : "verification failed");
  return finish({
    type: "verifier",
    turnId: row.run_id,
    itemId: String(row.id),
    passed,
    detail: clip(scrubText(detail) || (passed ? "verified" : "verification failed"), 8192),
  });
}

function projectCompaction(row: LogEvent, payload: Record<string, unknown>): EventItem | null {
  const steps = payload["steps"];
  let before = 0;
  let after = 0;
  if (Array.isArray(steps)) {
    for (const step of steps) {
      if (typeof step !== "object" || step === null) continue;
      const rec = step as Record<string, unknown>;
      if (typeof rec["tokensBefore"] === "number" && Number.isFinite(rec["tokensBefore"]) && before === 0) {
        before = Math.max(0, Math.floor(rec["tokensBefore"]));
      }
      if (typeof rec["tokensAfter"] === "number" && Number.isFinite(rec["tokensAfter"])) {
        after = Math.max(0, Math.floor(rec["tokensAfter"]));
      }
    }
  }
  return finish({ type: "compaction", turnId: row.run_id, before, after });
}

function projectTranscriptRewrite(row: LogEvent, payload: Record<string, unknown>): EventItem | null {
  if (payload["kind"] !== "compaction" && payload["kind"] !== "fold") return null;
  const supersedes = payload["supersedes"];
  const items = payload["items"];
  return finish({
    type: "compaction",
    turnId: row.run_id,
    before: Array.isArray(supersedes) ? supersedes.length : 0,
    after: Array.isArray(items) ? items.length : 0,
  });
}

type TranscriptPiece = { kind: "user" | "assistant" | "reasoning"; text: string };

function transcriptPieces(item: unknown): TranscriptPiece[] {
  if (typeof item !== "object" || item === null) return [];
  const rec = item as Record<string, unknown>;
  if (rec["kind"] === "user_text" && typeof rec["text"] === "string") return [{ kind: "user", text: rec["text"] }];
  if (rec["kind"] !== "assistant") return [];
  const out: TranscriptPiece[] = [];
  const reasoning = rec["reasoning"];
  if (Array.isArray(reasoning)) {
    const parts: string[] = [];
    for (const block of reasoning) {
      if (typeof block === "object" && block !== null && typeof (block as Record<string, unknown>)["text"] === "string") {
        parts.push((block as Record<string, unknown>)["text"] as string);
      }
    }
    if (parts.length > 0) out.push({ kind: "reasoning", text: parts.join("\n") });
  }
  if (typeof rec["text"] === "string" && rec["text"].length > 0) out.push({ kind: "assistant", text: rec["text"] });
  return out;
}

function projectTranscriptAppend(
  row: LogEvent,
  payload: Record<string, unknown>,
  opts: ProjectOptions,
): EventItem[] {
  const out: EventItem[] = [];
  if (typeof opts.loadBlob !== "function") return out;
  const metas = payload["items"];
  if (!Array.isArray(metas)) return out;
  for (const meta of metas) {
    if (typeof meta !== "object" || meta === null) continue;
    const ref = (meta as Record<string, unknown>)["blobRef"];
    if (typeof ref !== "string") continue;
    let decoded: unknown;
    try {
      decoded = opts.loadBlob(ref);
    } catch {
      continue;
    }
    const idx = (meta as Record<string, unknown>)["idx"];
    const itemId = `${row.id}:${typeof idx === "number" ? idx : 0}`;
    for (const piece of transcriptPieces(decoded)) {
      const text = clip(scrubText(piece.text), 65536);
      if (!text) continue;
      const item =
        piece.kind === "user"
          ? finish({ type: "user_message", turnId: row.run_id, text })
          : finish({ type: piece.kind === "assistant" ? "assistant_message" : "reasoning", turnId: row.run_id, itemId: piece.kind === "assistant" ? itemId : `${itemId}:r`, text });
      if (item) out.push(item);
    }
  }
  return out;
}

export function projectEvent(row: LogEvent, opts: ProjectOptions = {}): EventItem | null {
  return projectEvents(row, opts)[0] ?? null;
}

export function projectEvents(row: LogEvent, opts: ProjectOptions = {}): EventItem[] {
  const payload = parsePayload(row);
  if (!payload) return [];
  if (row.kind === "transcript.append") return projectTranscriptAppend(row, payload, opts);
  const one = projectSingle(row, payload, opts);
  return one ? [one] : [];
}

function projectSingle(row: LogEvent, payload: Record<string, unknown>, opts: ProjectOptions): EventItem | null {
  switch (row.kind) {
    case "tool.proposed":
      return projectToolProposed(row, payload);
    case "tool.result":
      return projectToolResult(row, payload);
    case "tool.denied":
      return projectToolDenied(row, payload);
    case "tool.approved":
      return projectToolApproved(row, payload);
    case "run.paused":
      return projectRunPaused(row, payload, opts);
    case "ask.resolved":
      return projectAskResolved(row, payload, opts);
    case "run.completed":
    case "run.failed":
    case "run.done_unverified":
    case "run.interrupted":
      return projectRunTerminal(row, payload);
    case "verifier.passed":
    case "verifier.failed":
      return projectVerifier(row, payload);
    case "governor.compacted":
      return projectCompaction(row, payload);
    case "transcript.rewrite":
      return projectTranscriptRewrite(row, payload);
    case "session.renamed":
      return typeof payload.title === "string" ? { type: "session.updated", fields: { title: payload.title } } : null;
    case "session.mode_changed":
      return typeof payload.mode === "string" ? { type: "session.updated", fields: { mode: payload.mode } } : null;
    case "session.model_changed": {
      const fields: Record<string, unknown> = {};
      if (typeof payload.model === "string") fields.model = payload.model;
      if (typeof payload.effort === "string") fields.effort = payload.effort;
      return { type: "session.updated", fields };
    }
    case "session.archived":
      return { type: "session.updated", fields: { archived: true } };
    case "session.unarchived":
      return { type: "session.updated", fields: { archived: false } };
    case "command.output": {
      if (typeof payload.name !== "string" || typeof payload.text !== "string") return null;
      return {
        type: "command.output",
        ...(typeof payload.turnId === "string" ? { turnId: payload.turnId } : {}),
        name: payload.name,
        text: payload.text,
      };
    }
    default:
      return null;
  }
}
