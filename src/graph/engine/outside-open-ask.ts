import { appendEvent } from "../../core/event-log.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import type { Verdict } from "../../gateway/chain-types.ts";
import { OutsideApprovals, type Approver } from "../../outside/approvals.ts";
import { itemCard } from "../../outside/card.ts";
import { inspectItem } from "../../outside/inspect.ts";
import { OUTSIDE_KINDS, type OutsideItem, type OutsideKind } from "../../outside/item.ts";
import { readHookConfig } from "../../config/hooks.ts";
import { readSkillFresh } from "../../skills/find.ts";
import { skillOutsideItem } from "../../skills/skill-approval.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import type { RunContext } from "./run-context.ts";

export interface OutsideItemRef {
  kind: OutsideKind;
  name: string;
  hash: string;
}

export interface OutsideApproverLike extends Approver {
  readonly projects?: readonly string[];
}

export interface OutsideOpenRequest {
  kind: OutsideKind;
  name: string;
  item: OutsideItem;
  projectRoot: string;
  stateDir: string;
  onApproved?: () => void;
}

export const OUTSIDE_APPROVER_RULE_MESSAGE =
  "only a person's client with the admin scope and no folder limit can approve an outside item";

/** Exact same rule as daemon `outside.approve`: human, admin scope, no folder limit. */
export function canApproveOutsideItem(client: OutsideApproverLike | null | undefined): client is OutsideApproverLike {
  if (!client) return false;
  if (client.kind !== "human") return false;
  if (!client.scopes.includes("admin")) return false;
  if ((client.projects?.length ?? 0) > 0) return false;
  return true;
}

export function parseOutsideItemRef(raw: unknown): OutsideItemRef | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.kind !== "string" || !(OUTSIDE_KINDS as readonly string[]).includes(rec.kind) || typeof rec.name !== "string" || typeof rec.hash !== "string") {
    return undefined;
  }
  if (rec.name.length === 0 || !/^[0-9a-f]{64}$/.test(rec.hash)) return undefined;
  return { kind: rec.kind as OutsideKind, name: rec.name, hash: rec.hash };
}

function sameRef(a: OutsideItemRef | undefined, kind: OutsideKind, name: string, hash: string): boolean {
  return a !== undefined && a.kind === kind && a.name === name && a.hash === hash;
}

function parseJson(raw: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function wasOutsideItemRefused(
  db: Database,
  sessionId: string,
  runId: string,
  kind: OutsideKind,
  name: string,
  hash: string,
): boolean {
  try {
    const rows = db
      .query(
        `SELECT payload FROM events
         WHERE kind = 'tool.denied'
           AND json_extract(payload, '$.refusedBy') = 'person'
           AND (run_id = ?1 OR run_id = ?2 OR run_id IN (SELECT turn_run_id FROM proj_session_runs WHERE run_id = ?1))`,
      )
      .all(sessionId, runId) as { payload: string }[];
    for (const row of rows) {
      if (sameRef(parseOutsideItemRef(parseJson(row.payload)["outsideItem"]), kind, name, hash)) return true;
    }
  } catch {}
  try {
    const resolvedRows = db
      .query(
        `SELECT payload FROM events
         WHERE kind = 'ask.resolved'
           AND json_extract(payload, '$.denied') = 1
           AND json_extract(payload, '$.refusedBy') = 'person'
           AND (run_id = ?1 OR run_id = ?2 OR run_id IN (SELECT turn_run_id FROM proj_session_runs WHERE run_id = ?1))`,
      )
      .all(sessionId, runId) as { payload: string }[];
    for (const row of resolvedRows) {
      if (sameRef(parseOutsideItemRef(parseJson(row.payload)["outsideItem"]), kind, name, hash)) return true;
    }
  } catch {}
  try {
    const heldRows = db
      .query(
        `SELECT e.id, e.payload FROM events e
         WHERE e.kind = 'action.held'
           AND (e.run_id = ?1 OR e.run_id = ?2 OR e.run_id IN (SELECT turn_run_id FROM proj_session_runs WHERE run_id = ?1))`,
      )
      .all(sessionId, runId) as { id: number; payload: string }[];
    for (const row of heldRows) {
      if (!sameRef(parseOutsideItemRef(parseJson(row.payload)["outsideItem"]), kind, name, hash)) continue;
      const ans = db
        .query(
          `SELECT json_extract(payload, '$.decision') AS decision FROM events
           WHERE kind = 'held.answered' AND json_extract(payload, '$.heldId') = ?1
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(row.id) as { decision: unknown } | null;
      if (ans?.decision === "no") return true;
    }
  } catch {}
  return false;
}

export function alreadyWarnedOutsideItem(db: Database, sessionId: string, runId: string, kind: OutsideKind, name: string, hash: string): boolean {
  try {
    const rows = db
      .query(
        `SELECT payload FROM events
         WHERE kind = 'loop.warn'
           AND json_extract(payload, '$.kind') = 'outside_item_needs_approval'
           AND (run_id = ?1 OR run_id = ?2 OR run_id IN (SELECT turn_run_id FROM proj_session_runs WHERE run_id = ?1))`,
      )
      .all(sessionId, runId) as { payload: string }[];
    return rows.some((r) => sameRef(parseOutsideItemRef(parseJson(r.payload)["outsideItem"]), kind, name, hash));
  } catch {
    return false;
  }
}

export function approveOutsideItemFromClient(opts: {
  stateDir: string;
  projectRoot: string;
  items: readonly OutsideItem[];
  ref: OutsideItemRef;
  client: OutsideApproverLike | null | undefined;
}): { ok: true } | { ok: false; code: "needs_human" | "stale"; reason: string } {
  if (!canApproveOutsideItem(opts.client)) {
    return { ok: false, code: "needs_human", reason: OUTSIDE_APPROVER_RULE_MESSAGE };
  }
  const item = opts.items.find((i) => i.kind === opts.ref.kind && i.name === opts.ref.name);
  if (!item) {
    return { ok: false, code: "stale", reason: `${opts.ref.kind} ${opts.ref.name} is no longer available; look at it again` };
  }
  let seen;
  try {
    seen = inspectItem(item, { projectRoot: opts.projectRoot });
  } catch (err) {
    return { ok: false, code: "stale", reason: `${opts.ref.kind} ${opts.ref.name} could not be checked: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (seen.hash !== opts.ref.hash) {
    return { ok: false, code: "stale", reason: `${opts.ref.kind} ${opts.ref.name} changed since it was shown; look at it again` };
  }
  try {
    new OutsideApprovals(opts.stateDir).approve(item, seen, opts.client);
  } catch (err) {
    return { ok: false, code: "needs_human", reason: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true };
}

/** Returns hook outside-items from user, local, and project configs for outside-item approval handlers. */
export function hookOutsideItemsForProject(stateDir: string, projectRoot: string): OutsideItem[] {
  return readHookConfig({ projectRoot, stateDir })?.hooks.map((h) => h.item) ?? [];
}

/** Builds an OutsideOpenRequest only for a project skill with scripts in `needs-approval` with a saved `clean` check. */
export function skillOutsideOpenRequest(
  rc: RunContext,
  toolName: string,
  args: unknown,
  opts?: { resumingOutsideAsk?: boolean },
): OutsideOpenRequest | null {
  if (toolName !== "skill" || !rc.opts.skills || !rc.opts.stateDir) return null;
  if (typeof args !== "object" || args === null) return null;
  const name = (args as Record<string, unknown>).name;
  if (typeof name !== "string" || name.length === 0) return null;
  const skills = rc.opts.skills;
  const skill = skills.skill(name);
  const status = skills.status(name);
  if (!skill || !status || skill.layer !== "project") return null;
  if (status.state !== "needs-approval") return null;
  if (status.check?.outcome !== "clean") return null;
  if (!opts?.resumingOutsideAsk) {
    const fresh = readSkillFresh(skill);
    if ("warning" in fresh || fresh.skill.hash !== skill.hash) return null;
  }
  const item = skillOutsideItem(skill, rc.opts.projectRoot);
  if (!item) return null;
  return {
    kind: "skill",
    name: skill.name,
    item,
    projectRoot: rc.opts.projectRoot,
    stateDir: rc.opts.stateDir,
    onApproved: () => skills.refresh(),
  };
}

/** Builds an OutsideOpenRequest for a configured guide named in a `guide` tool call. */
export function guideOutsideOpenRequest(
  rc: RunContext,
  toolName: string,
  args: unknown,
): OutsideOpenRequest | null {
  if (toolName !== "guide" || !rc.opts.guides || !rc.opts.stateDir) return null;
  if (typeof args !== "object" || args === null) return null;
  const name = (args as Record<string, unknown>).name;
  if (typeof name !== "string" || name.length === 0) return null;
  const item = rc.opts.guides.item(name);
  if (!item) return null;
  return {
    kind: "guide",
    name,
    item,
    projectRoot: rc.opts.projectRoot,
    stateDir: rc.opts.stateDir,
  };
}

const HELD_APPROVAL_ID = /^held:.+:h(\d+)$/;

/** Parses the event id from a `heldReplay` approval id (`held:<sessionId>:h<id>`). */
export function parseHeldApprovalId(approvalId: string | undefined): number | undefined {
  if (!approvalId) return undefined;
  const match = HELD_APPROVAL_ID.exec(approvalId);
  if (!match) return undefined;
  const heldId = Number(match[1]);
  return Number.isSafeInteger(heldId) ? heldId : undefined;
}

/** True when a `heldReplay` approval id answered an MCP server card rather than the call itself. */
export function isHeldMcpServerApproval(db: Database, approvalId: string | undefined): boolean {
  const heldId = parseHeldApprovalId(approvalId);
  if (heldId === undefined) return false;
  try {
    const row = db
      .query("SELECT json_extract(payload, '$.outsideItem') AS outsideItem FROM events WHERE id = ? AND kind = 'action.held'")
      .get(heldId) as { outsideItem: string | null } | null;
    if (!row?.outsideItem) return false;
    return parseOutsideItemRef(parseJson(row.outsideItem))?.kind === "mcp-server";
  } catch {
    return false;
  }
}

export function isResumingOutsideCard(
  db: Database,
  runId: string,
  kind: OutsideKind,
  outsideShownHash: string | undefined,
  approvalId: string | undefined,
): boolean {
  const heldId = parseHeldApprovalId(approvalId);
  if (heldId !== undefined) {
    try {
      const row = db
        .query("SELECT json_extract(payload, '$.outsideItem') AS outsideItem FROM events WHERE id = ? AND kind = 'action.held'")
        .get(heldId) as { outsideItem: string | null } | null;
      if (row?.outsideItem && parseOutsideItemRef(parseJson(row.outsideItem))?.kind === kind) return true;
    } catch {}
  }
  if (outsideShownHash === undefined) return false;
  try {
    const row = db
      .query("SELECT json_extract(payload, '$.outsideItem') AS outsideItem FROM events WHERE run_id = ? AND kind = 'run.paused' ORDER BY seq DESC LIMIT 1")
      .get(runId) as { outsideItem: string | null } | null;
    if (!row?.outsideItem) return false;
    const ref = parseOutsideItemRef(parseJson(row.outsideItem));
    return ref?.kind === kind && ref.hash === outsideShownHash;
  } catch {
    return false;
  }
}

/** True when resuming from an MCP server card (direct pause or `heldReplay`), so its approval never answers the call. */
export function isResumingMcpServerCard(
  db: Database,
  runId: string,
  outsideShownHash: string | undefined,
  approvalId: string | undefined,
): boolean {
  return isResumingOutsideCard(db, runId, "mcp-server", outsideShownHash, approvalId);
}

/** Builds an OutsideOpenRequest for an unapproved MCP server needed by a bridge search or server tool call. */
export function mcpOutsideOpenRequest(
  rc: RunContext,
  toolName: string,
  args: unknown,
): OutsideOpenRequest | null {
  if (!rc.opts.mcp || !rc.opts.stateDir) return null;
  const item = rc.opts.mcp.itemNeedingApproval(toolName, args, rc.opts.sessionId ?? rc.runId);
  if (!item) return null;
  return {
    kind: item.kind,
    name: item.name,
    item,
    projectRoot: rc.opts.projectRoot,
    stateDir: rc.opts.stateDir,
  };
}

/**
 * Decides whether opening an unapproved outside item (`skill`, `guide`, or `mcp-server`) asks, holds, warns, or passes through.
 * Returns `null` to let the tool run (already approved, plan mode for skills/guides, or unattended).
 */
export function resolveOutsideOpenAsk(
  rc: RunContext,
  req: OutsideOpenRequest,
  opts: { approvalId?: string; shownHash?: string; approver?: OutsideApproverLike } = {},
): Verdict | null {
  const { db, opts: execOpts, runId } = rc;
  const sessionId = execOpts.sessionId ?? runId;
  if (execOpts.mode === "plan") {
    if (req.kind !== "mcp-server") return null;
    return {
      verdict: "deny",
      reason: `Server "${req.name}" needs approval and cannot start in plan mode`,
    };
  }
  if (req.kind === "mcp-server" && execOpts.attended !== true) {
    return {
      verdict: "deny",
      reason: `Server "${req.name}" is not approved and cannot be approved in this run.`,
    };
  }
  if (execOpts.attended !== true) return null;

  const approvals = new OutsideApprovals(req.stateDir);
  const card = itemCard(req.item, approvals, { projectRoot: req.projectRoot });
  const cardText = card.lines.join("\n");
  if (card.state === "approved") {
    req.onApproved?.();
    return null;
  }
  if (card.state === "broken" || card.tooLarge || !card.hash) {
    return { verdict: "deny", reason: cardText };
  }
  const ref: OutsideItemRef = { kind: req.kind, name: req.name, hash: card.hash };

  if (rc.desugared.tier === "auto") {
    if (!alreadyWarnedOutsideItem(db, sessionId, runId, req.kind, req.name, card.hash)) {
      try {
        withLogWriteRetry("loop.warn.outside_item", () =>
          appendEvent(
            db,
            runId,
            "loop.warn",
            {
              kind: "outside_item_needs_approval",
              outsideItem: ref,
              message: `${req.kind} ${req.name} needs approval; run "koichi outside approve ${req.kind} ${req.name}"`,
            },
            { actor: "kernel" },
          ),
        );
      } catch {}
    }
    return {
      verdict: "deny",
      reason: `${req.kind} ${req.name} needs approval before it can be used; run "koichi outside approve ${req.kind} ${req.name}"`,
      outsideItem: ref,
    };
  }

  if (opts.approvalId !== undefined && opts.shownHash !== undefined) {
    if (opts.shownHash !== card.hash) {
      return {
        verdict: "deny",
        reason: `${req.kind} ${req.name} changed since it was shown; look at it again`,
        outsideItem: ref,
      };
    }
    if (!opts.approver) {
      return { verdict: "deny", reason: OUTSIDE_APPROVER_RULE_MESSAGE, outsideItem: ref };
    }
    const approved = approveOutsideItemFromClient({
      stateDir: req.stateDir,
      projectRoot: req.projectRoot,
      items: [req.item],
      ref: ref,
      client: opts.approver,
    });
    if (!approved.ok) {
      return { verdict: "deny", reason: approved.reason, outsideItem: ref };
    }
    req.onApproved?.();
    return null;
  }

  if (wasOutsideItemRefused(db, sessionId, runId, req.kind, req.name, card.hash)) {
    return {
      verdict: "deny",
      reason: `${req.kind} ${req.name} was refused earlier and will not be asked again for this version`,
      outsideItem: ref,
    };
  }

  return {
    verdict: "ask",
    askScope: "always_ask_class",
    reason: cardText,
    inProjectRoot: req.item.layer === "project",
    outsideItem: ref,
    outsideItemCard: card.lines,
  };
}
