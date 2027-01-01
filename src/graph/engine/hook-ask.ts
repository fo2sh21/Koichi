import { appendEvent } from "../../core/event-log.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import type { Verdict } from "../../gateway/chain-types.ts";
import { argHash } from "../../gateway/grants.ts";
import { HOOK_JOBS } from "../../hooks/types.ts";
import { OutsideApprovals } from "../../outside/approvals.ts";
import { itemCard } from "../../outside/card.ts";
import type { OutsideItem } from "../../outside/item.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import {
  alreadyWarnedOutsideItem,
  approveOutsideItemFromClient,
  parseOutsideItemRef,
  wasOutsideItemRefused,
  type OutsideApproverLike,
  type OutsideItemRef,
} from "./outside-open-ask.ts";
import type { RunContext } from "./run-context.ts";

function parseJson(raw: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function sameHookRef(raw: unknown, name: string, hash: string): boolean {
  const ref = parseOutsideItemRef(raw);
  return ref !== undefined && ref.kind === "hook" && ref.name === name && ref.hash === hash;
}

function wasHookAsked(db: Database, sessionId: string, runId: string, name: string, hash: string): boolean {
  try {
    const rows = db
      .query(
        `SELECT payload FROM events
         WHERE kind IN ('run.paused', 'action.held')
           AND (run_id = ?1 OR run_id = ?2 OR run_id IN (SELECT turn_run_id FROM proj_session_runs WHERE run_id = ?1))`,
      )
      .all(sessionId, runId) as { payload: string }[];
    return rows.some((r) => sameHookRef(parseJson(r.payload)["outsideItem"], name, hash));
  } catch {
    return false;
  }
}

function candidateHookItems(rc: RunContext): OutsideItem[] {
  const hooks = rc.opts.hooks;
  if (!hooks) return [];
  const seen = new Set<string>();
  const items: OutsideItem[] = [];
  for (const job of HOOK_JOBS) {
    if (job === "janitor" && !hooks.trustedFolder) continue;
    let uses;
    try {
      uses = hooks.set.look(job);
    } catch {
      continue;
    }
    for (const use of uses) {
      if (use.state === "approved") continue;
      if (use.hook === null) continue;
      const item = use.hook.item;
      const key = `${item.layer}\0${item.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
  }
  return items;
}

function warnHookOnce(
  rc: RunContext,
  sessionId: string,
  ref: OutsideItemRef,
  message: string,
): void {
  if (alreadyWarnedOutsideItem(rc.db, sessionId, rc.runId, "hook", ref.name, ref.hash)) return;
  try {
    withLogWriteRetry("loop.warn.hook_needs_approval", () =>
      appendEvent(
        rc.db,
        rc.runId,
        "loop.warn",
        {
          kind: "outside_item_needs_approval",
          outsideItem: ref,
          message,
        },
        { actor: "kernel" },
      ),
    );
  } catch {}
}

function holdHookCard(
  rc: RunContext,
  input: { nodeId: string; toolName: string; proposalId: number },
  item: OutsideItem,
  ref: OutsideItemRef,
  cardLines: readonly string[],
  cardText: string,
): void {
  withLogWriteRetry("action.held.hook", () =>
    appendEvent(
      rc.db,
      rc.runId,
      "action.held",
      {
        nodeId: input.nodeId,
        tool: input.toolName,
        proposalId: input.proposalId,
        argHash: argHash("hook", { name: item.name, hash: ref.hash }),
        askKind: "tool",
        askScope: "always_ask_class",
        reason: cardText,
        inProjectRoot: item.layer === "project",
        outsideItem: ref,
        card: [...cardLines],
      },
      { parentId: input.proposalId, actor: "kernel" },
    ),
  );
}

/**
 * Checks new or changed hooks at tool call time.
 * Returns an `ask` verdict only when build mode must pause for a person; otherwise records
 * a held question (smart/auto) or single warning (unattended) and returns `null` so the call proceeds.
 */
export function resolveHookAsk(
  rc: RunContext,
  input: {
    nodeId: string;
    toolName: string;
    ensureProposal: () => number;
    approvalId?: string;
    shownHash?: string;
    approver?: OutsideApproverLike;
  },
): Verdict | null {
  const { opts } = rc;
  if (!opts.hooks || !opts.stateDir) return null;
  if (rc.currentCaller?.kind === "script") return null;
  if (opts.mode === "plan") return null;

  const sessionId = opts.sessionId ?? rc.runId;
  const approvals = new OutsideApprovals(opts.stateDir);
  const items = candidateHookItems(rc);
  if (items.length === 0) return null;

  const unattended = opts.attended !== true;
  const nonBlockingAsk =
    opts.smart === true || opts.holdAsks !== undefined || opts.alwaysAllow === true || rc.desugared.tier === "auto";

  for (const item of items) {
    let card;
    try {
      card = itemCard(item, approvals, { projectRoot: opts.projectRoot });
    } catch {
      continue;
    }
    if (card.state === "approved" || card.state === "broken" || card.tooLarge || !card.hash) continue;
    const ref: OutsideItemRef = { kind: "hook", name: item.name, hash: card.hash };
    const cardText = card.lines.join("\n");

    if (unattended) {
      warnHookOnce(
        rc,
        sessionId,
        ref,
        `hook ${item.name} needs approval and is off; run "koichi outside approve hook ${item.name}"`,
      );
      continue;
    }

    if (input.approvalId !== undefined && input.shownHash === card.hash) {
      const approved = approveOutsideItemFromClient({
        stateDir: opts.stateDir,
        projectRoot: opts.projectRoot,
        items: [item],
        ref,
        client: input.approver,
      });
      if (!approved.ok) {
        warnHookOnce(rc, sessionId, ref, approved.reason);
      }
      continue;
    }

    if (wasOutsideItemRefused(rc.db, sessionId, rc.runId, "hook", item.name, card.hash)) continue;
    if (wasHookAsked(rc.db, sessionId, rc.runId, item.name, card.hash)) continue;

    if (nonBlockingAsk) {
      holdHookCard(
        rc,
        { nodeId: input.nodeId, toolName: input.toolName, proposalId: input.ensureProposal() },
        item,
        ref,
        card.lines,
        cardText,
      );
      continue;
    }

    return {
      verdict: "ask",
      askScope: "always_ask_class",
      reason: cardText,
      inProjectRoot: item.layer === "project",
      outsideItem: ref,
      outsideItemCard: card.lines,
    };
  }
  return null;
}
