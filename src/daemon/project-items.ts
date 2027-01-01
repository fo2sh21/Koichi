import { argHash } from "../gateway/grants.ts";
import { formatApprovalCard } from "./card-title.ts";
import { scrubSecrets, type Actor, type LogEvent } from "../core/event-log.ts";
import { EventItem } from "../protocol/events.ts";
import type { ProjectOptions } from "./project.ts";
import { askTitle } from "./ask-title.ts";
import { getTool } from "../tools/registry.ts";
import { sessionGrantRefused, sessionRepeatRefused } from "./sessions/session-allow-rule.ts";

export function scrubText(value: unknown): string {
  if (typeof value !== "string") return "";
  const out = scrubSecrets(value);
  return typeof out === "string" ? out : "";
}

export function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

function firstLine(text: string): string {
  const idx = text.search(/\r|\n/);
  return (idx < 0 ? text : text.slice(0, idx)).trim();
}

export function parsePayload(row: LogEvent): Record<string, unknown> | null {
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

function proposalOfAskId(askId: string): string | null {
  const match = /^p([0-9]+)(?:-[0-9]+)?$/.exec(askId);
  return match?.[1] ?? null;
}

function pauseAskIdFor(row: LogEvent, payload: Record<string, unknown>, opts: ProjectOptions): string {
  const payloadProposalId = numField(payload, "proposalId");
  const proposalId =
    payloadProposalId !== null && Number.isInteger(payloadProposalId) ? payloadProposalId : row.parent_id;
  if (typeof opts.pauseAskIdFor === "function") {
    try {
      const fromLog = opts.pauseAskIdFor(row.run_id, row.id, proposalId);
      if (typeof fromLog === "string" && fromLog.length > 0) return fromLog;
    } catch {}
  }
  return proposalId !== null ? `p${proposalId}` : `e${row.id}`;
}

function resolutionAskId(row: LogEvent, payload: Record<string, unknown>, opts: ProjectOptions): string {
  const direct = askIdFor(row, payload);
  if (!direct.startsWith("p") || typeof opts.pausedAskBefore !== "function") return direct;
  try {
    const latest = opts.pausedAskBefore(row.run_id, row.id);
    if (latest !== null && proposalOfAskId(latest) === proposalOfAskId(direct)) return latest;
  } catch {}
  return direct;
}

export function toolTitle(tool: string, args: unknown): string {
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

function byFor(
  actor: Actor,
  program?: unknown,
): { clientId: string; kind: "human" | "agent"; program?: string; actsAsUser?: true } {
  const named = typeof program === "string" && program.length > 0 ? program : undefined;
  if (actor === "user") return { clientId: "user", kind: "human", ...(named !== undefined ? { program: named, actsAsUser: true as const } : {}) };
  return { clientId: actor, kind: "agent", ...(named !== undefined ? { program: named, actsAsUser: true as const } : {}) };
}

export function finish(item: unknown): EventItem | null {
  const checked = EventItem.safeParse(scrubSecrets(item));
  return checked.success ? checked.data : null;
}

export function projectToolProposed(row: LogEvent, payload: Record<string, unknown>): EventItem | null {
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

export function projectToolResult(row: LogEvent, payload: Record<string, unknown>): EventItem | null {
  const tool = strField(payload, "tool");
  if (!tool) return null;
  const ok = payload["ok"] === true;
  const reason = strField(payload, "reason");
  if (reason === "skipped_after_failure") {
    return finish({
      type: "tool_result",
      turnId: row.run_id,
      itemId: proposalItemId(row, payload),
      tool: clip(tool, 256),
      status: "skipped",
      summary: "skipped: an earlier call in this batch failed",
    });
  }
  const text = scrubText(outputText(payload));
  const errText = scrubText(strField(payload, "error") ?? reason ?? "");
  const summary = clip(firstLine(text) || firstLine(errText) || (ok ? "ok" : "error"), 4096);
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

export function projectToolDenied(row: LogEvent, payload: Record<string, unknown>, opts: ProjectOptions = {}): EventItem | null {
  const reason = clip(firstLine(scrubText(strField(payload, "reason") ?? "")), 1024);
  return finish({
    type: "ask.resolved",
    askId: resolutionAskId(row, payload, opts),
    decision: "denied",
    by: byFor(row.actor, payload["program"]),
    ...(reason.length > 0 ? { reason } : {}),
  });
}

export function projectToolApproved(row: LogEvent, payload: Record<string, unknown>, opts: ProjectOptions = {}): EventItem | null {
  if (strField(payload, "humanApprovalId") === null) return null;
  return finish({
    type: "ask.resolved",
    askId: resolutionAskId(row, payload, opts),
    decision: "approved",
    by: byFor(row.actor, payload["program"]),
  });
}

const VERIFY_TITLE = "This turn's changes are unverified: the harness couldn't check what its commands did. Accept the result, or reject it to end the turn as failed.";

function asksAlways(reason: string, opts: ProjectOptions, payload: Record<string, unknown>, proposal: { tool: string; args: unknown }): boolean {
  if (opts.registry === undefined) return true;
  const kind = reason === "awaiting-amendment" ? "amendment" : strField(payload, "tool") === "ask_user" ? "ask_user" : "tool";
  return sessionGrantRefused(
    opts.registry,
    { askScope: strField(payload, "askScope"), outsideItem: payload["outsideItem"] !== undefined, kind },
    proposal,
  );
}

function repeatRefused(payload: Record<string, unknown>, proposal: { tool: string; args: unknown }, opts: ProjectOptions): boolean {
  if (opts.registry === undefined) return true;
  const ask = { askScope: strField(payload, "askScope"), irreversible: payload["irreversible"] === true, outsideItem: payload["outsideItem"] !== undefined };
  return sessionRepeatRefused(opts.registry, ask, proposal);
}

function turnGrantable(reason: string, payload: Record<string, unknown>, proposal: { tool: string; args: unknown }, opts: ProjectOptions): boolean {
  return reason !== "awaiting-amendment" && !asksAlways(reason, opts, payload, proposal);
}

export function projectRunPaused(row: LogEvent, payload: Record<string, unknown>, opts: ProjectOptions): EventItem | null {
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
        askId: pauseAskIdFor(row, payload, opts),
        turnId: row.run_id,
        kind: "verification",
        title: VERIFY_TITLE,
        argHash: argHash("verify", { unverifiedEventIds: ids }),
      });
    }
    const tool = strField(payload, "tool");
    const question = strField(payload, "question");
    let proposal: { tool: string; args: unknown } | null = null;
    if (row.parent_id !== null && typeof opts.proposalArgs === "function") {
      try {
        proposal = opts.proposalArgs(row.parent_id);
      } catch {}
    }
    const outsideKind = typeof payload["outsideItem"] === "object" && payload["outsideItem"] !== null
      ? (payload["outsideItem"] as Record<string, unknown>)["kind"]
      : undefined;
    const mcpDefHash = strField(payload, "mcpDefHash");
    const isMcpToolAsk =
      reason !== "awaiting-amendment" &&
      tool !== null &&
      tool !== "ask_user" &&
      payload["outsideItem"] === undefined &&
      opts.registry !== undefined &&
      getTool(opts.registry, tool)?.mcp !== undefined;
    const rawCardLines = Array.isArray(payload["card"])
      ? payload["card"].filter((l): l is string => typeof l === "string")
      : [];
    const cardTitle =
      rawCardLines.length > 0 && (outsideKind === "mcp-server" || mcpDefHash !== null)
        ? formatApprovalCard(rawCardLines, {
            hash: mcpDefHash !== null && outsideKind !== "mcp-server" ? mcpDefHash : null,
          })
        : undefined;
    const explicit = question ?? strField(payload, "why");
    const described = proposal ? askTitle(proposal.tool, toolTitle(proposal.tool, proposal.args), strField(payload, "askScope") ?? undefined) : undefined;
    const title = clip(cardTitle ?? explicit ?? described ?? reason, 4096) || reason;
    const item: Record<string, unknown> = {
      type: "ask.opened",
      askId: pauseAskIdFor(row, payload, opts),
      turnId: row.run_id,
      kind: reason === "awaiting-amendment" ? "amendment" : tool === "ask_user" ? "ask_user" : "tool",
      title,
    };
    if (tool) item["tool"] = clip(tool, 256);
    if (proposal) item["argHash"] = argHash(proposal.tool, proposal.args);
    if (proposal && tool !== "ask_user" && !turnGrantable(reason, payload, proposal, opts)) item["grantable"] = false;
    if (proposal && tool !== "ask_user" && (asksAlways(reason, opts, payload, proposal) || isMcpToolAsk)) {
      item["sessionAllowable"] = !repeatRefused(payload, proposal, opts);
    }
    if (isMcpToolAsk && mcpDefHash !== null) item["alwaysAllowable"] = true;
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
  if (typeof opts.pausedAskBefore === "function") {
    try {
      const latest = opts.pausedAskBefore(row.run_id, row.id);
      if (latest !== null) {
        if (direct.startsWith("e")) return latest;
        if (direct.startsWith("p") && proposalOfAskId(latest) === proposalOfAskId(direct)) return latest;
      }
    } catch {}
  }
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

export function projectAskResolved(row: LogEvent, payload: Record<string, unknown>, opts: ProjectOptions): EventItem | null {
  const askId = resolvedAskId(row, payload, opts);
  if (payload["denied"] === true) {
    const reason = clip(firstLine(scrubText(strField(payload, "reason") ?? "")), 1024);
    return finish({
      type: "ask.resolved",
      askId,
      decision: "denied",
      by: byFor(row.actor, payload["program"]),
      ...(reason.length > 0 ? { reason } : {}),
    });
  }
  if (strField(payload, "humanApprovalId") !== null) {
    return finish({ type: "ask.resolved", askId, decision: "approved", by: byFor(row.actor, payload["program"]) });
  }
  if ("answer" in payload) {
    return finish({ type: "ask.resolved", askId, decision: "answered", by: byFor(row.actor, payload["program"]) });
  }
  return null;
}

function nonEmptyStr(payload: Record<string, unknown>, key: string): string | null {
  const value = strField(payload, key);
  return value !== null && value.trim().length > 0 ? value : null;
}

function terminalReason(payload: Record<string, unknown>): string | null {
  const reason = nonEmptyStr(payload, "reason");
  const detail = nonEmptyStr(payload, "detail");
  if (!reason) return detail ?? nonEmptyStr(payload, "summary");
  const sub = nonEmptyStr(payload, "subReason");
  const head = sub && sub !== reason ? `${reason} (${sub})` : reason;
  return detail && detail !== reason && detail !== sub ? `${head}: ${detail}` : head;
}

export function projectRunTerminal(row: LogEvent, payload: Record<string, unknown>): EventItem | null {
  const reason = terminalReason(payload);
  const status =
    row.kind === "run.completed"
      ? "succeeded"
      : row.kind === "run.failed"
        ? "failed"
        : row.kind === "run.interrupted"
          ? "interrupted"
          : "done_unverified";
  const item: Record<string, unknown> = { type: "turn.ended", turnId: row.run_id, status };
  if (reason) {
    const scrubbed = clip(scrubText(reason), 4096);
    if (scrubbed.length > 0) item["reason"] = scrubbed;
  }
  if (row.kind === "run.done_unverified") {
    const ids = payload["unverifiedEventIds"];
    if (Array.isArray(ids)) {
      const cursors = ids.filter((v): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0);
      if (cursors.length > 0) item["unverifiedEventIds"] = cursors;
    }
  }
  return finish(item);
}

export function projectVerifier(row: LogEvent, payload: Record<string, unknown>): EventItem | null {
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

export function projectCompaction(row: LogEvent, payload: Record<string, unknown>): EventItem | null {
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

const REVIEWED_SKIP_REASONS = new Set(["reviewer-unavailable", "reviewer-unparseable", "reviewer-oversize"]);

export function projectToolReviewed(row: LogEvent, payload: Record<string, unknown>): EventItem | null {
  const askId = strField(payload, "askId");
  const verdict = strField(payload, "verdict");
  const reason = strField(payload, "reason");
  if (askId === null || (verdict !== "allow" && verdict !== "refuse" && verdict !== "ask") || reason === null) return null;
  if (REVIEWED_SKIP_REASONS.has(reason)) return null;
  const proposalId = askId.split(":")[2];
  if (proposalId === undefined || !/^[0-9]+$/.test(proposalId)) return null;
  const model = strField(payload, "reviewerModel") ?? "unknown";
  const scrubbed = scrubText(reason);
  if (scrubbed.length === 0) return null;
  return finish({
    type: "tool.reviewed",
    turnId: row.run_id,
    itemId: proposalId,
    verdict,
    reason: clip(scrubbed, 1024),
    model: clip(scrubText(model) || "unknown", 256),
  });
}
