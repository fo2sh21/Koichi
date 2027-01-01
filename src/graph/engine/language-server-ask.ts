import { appendEvent } from "../../core/event-log.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { argHash } from "../../gateway/grants.ts";
import type { PermMode } from "../../gateway/permissions/decide.ts";
import { DEFAULT_TABLE } from "../../gateway/permissions/table.ts";
import { canonicalRoot } from "../../index/lsp/protocol.ts";
import { isRowEnabled, type LspServerRow } from "../../index/lsp/registry.ts";
import type { ResolvedServerOk } from "../../index/lsp/resolve.ts";
import { OutsideApprovals } from "../../outside/approvals.ts";
import { itemCard, type ItemCard } from "../../outside/card.ts";
import type { OutsideItem } from "../../outside/item.ts";
import { languageServerOutsideItem, type EngineLsp } from "../../runtime/lsp-home.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import {
  alreadyWarnedOutsideItem,
  parseOutsideItemRef,
  wasOutsideItemRefused,
  type OutsideItemRef,
} from "./outside-open-ask.ts";
import type { RunContext } from "./run-context.ts";

export type LanguageServerDecision =
  | { readonly action: "start"; readonly digest?: string }
  | { readonly action: "asked" }
  | { readonly action: "never" };

export interface LanguageServerPeekInput {
  readonly row: LspServerRow;
  readonly resolved: ResolvedServerOk;
  readonly lsp: EngineLsp;
}

export type LanguageServerPeek =
  | { readonly action: "start"; readonly digest?: string }
  | { readonly action: "asked" }
  | { readonly action: "no" }
  | { readonly action: "would_warn"; readonly ref: OutsideItemRef; readonly message: string }
  | { readonly action: "would_ask"; readonly item: OutsideItem; readonly ref: OutsideItemRef; readonly card: ItemCard };

function startPeek(card: ItemCard): LanguageServerPeek {
  return { action: "start", ...(card.programDigest === undefined ? {} : { digest: card.programDigest }) };
}

function parseJson(raw: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function sameLspRef(raw: unknown, name: string, hash: string): boolean {
  const ref = parseOutsideItemRef(raw);
  return ref !== undefined && ref.kind === "language-server" && ref.name === name && ref.hash === hash;
}

function wasLspAsked(db: Database, sessionId: string, runId: string, name: string, hash: string): boolean {
  try {
    const rows = db
      .query(
        `SELECT payload FROM events
         WHERE kind IN ('run.paused', 'action.held')
           AND (run_id = ?1 OR run_id = ?2 OR run_id IN (SELECT turn_run_id FROM proj_session_runs WHERE run_id = ?1))`,
      )
      .all(sessionId, runId) as { payload: string }[];
    return rows.some((r) => sameLspRef(parseJson(r.payload)["outsideItem"], name, hash));
  } catch {
    return false;
  }
}

function warnLspOnce(rc: RunContext, sessionId: string, ref: OutsideItemRef, message: string): void {
  if (alreadyWarnedOutsideItem(rc.db, sessionId, rc.runId, "language-server", ref.name, ref.hash)) return;
  try {
    withLogWriteRetry("loop.warn.lsp_needs_approval", () =>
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

function holdLspCard(
  rc: RunContext,
  input: { nodeId: string; toolName: string; proposalId: number },
  item: OutsideItem,
  ref: OutsideItemRef,
  cardLines: readonly string[],
  cardText: string,
): void {
  withLogWriteRetry("action.held.lsp", () =>
    appendEvent(
      rc.db,
      rc.runId,
      "action.held",
      {
        nodeId: input.nodeId,
        tool: input.toolName,
        proposalId: input.proposalId,
        argHash: argHash("language-server", { name: item.name, hash: ref.hash }),
        askKind: "tool",
        askScope: "always_ask_class",
        reason: cardText,
        inProjectRoot: false,
        outsideItem: ref,
        card: [...cardLines],
      },
      { parentId: input.proposalId, actor: "kernel" },
    ),
  );
}

function permModeOf(rc: RunContext): PermMode {
  if (rc.opts.mode === "plan") return "plan";
  if (rc.desugared.tier === "auto") return "auto";
  if (rc.opts.smart === true) return "smart";
  return "build";
}

export function cannotStartLanguageServer(rc: RunContext, lsp: EngineLsp): boolean {
  const { opts } = rc;
  if (!opts.stateDir) return true;
  if (!lsp.trustedFolder) return true;
  if (opts.mode === "plan") return true;
  if (!lsp.config.enabled) return true;
  if (rc.currentCaller?.kind === "script") return true;
  const permMode = permModeOf(rc);
  const cmdValue = opts.permissions?.table[permMode]?.cmd ?? DEFAULT_TABLE[permMode].cmd;
  return cmdValue === "deny";
}

export function peekLanguageServer(rc: RunContext, input: LanguageServerPeekInput): LanguageServerPeek {
  const { opts } = rc;
  if (cannotStartLanguageServer(rc, input.lsp)) return { action: "no" };
  if (!opts.stateDir) return { action: "no" };
  if (!isRowEnabled(input.row, input.lsp.config)) return { action: "no" };

  const permMode = permModeOf(rc);
  const cmdValue = opts.permissions?.table[permMode]?.cmd ?? DEFAULT_TABLE[permMode].cmd;

  const rootReal = canonicalRoot(opts.projectRoot);
  const item = languageServerOutsideItem(input.row.name, rootReal, input.resolved, input.lsp.definedIn);
  let card: ItemCard;
  try {
    const approvals = new OutsideApprovals(opts.stateDir);
    card = itemCard(item, approvals, { projectRoot: rootReal });
  } catch {
    return { action: "no" };
  }
  if (card.state === "broken" || card.tooLarge || !card.hash) return { action: "no" };
  if (card.state === "approved") return startPeek(card);

  const sessionId = opts.sessionId ?? rc.runId;
  if (wasOutsideItemRefused(rc.db, sessionId, rc.runId, "language-server", item.name, card.hash)) {
    return { action: "no" };
  }

  const needsApproval = permMode === "build" || cmdValue === "ask" || cmdValue === "review";
  if (!needsApproval) return startPeek(card);

  const ref: OutsideItemRef = { kind: "language-server", name: item.name, hash: card.hash };
  const unattended = opts.attended !== true || opts.sessionId === undefined;
  if (unattended) {
    if (alreadyWarnedOutsideItem(rc.db, sessionId, rc.runId, "language-server", ref.name, ref.hash)) {
      return { action: "no" };
    }
    return {
      action: "would_warn",
      ref,
      message: `language server ${item.name} needs approval and is off; run "koichi outside approve language-server ${item.name}"`,
    };
  }

  if (wasLspAsked(rc.db, sessionId, rc.runId, item.name, card.hash)) {
    return { action: "asked" };
  }
  return { action: "would_ask", item, ref, card };
}

export function decideLanguageServer(
  rc: RunContext,
  input: {
    nodeId: string;
    toolName: string;
    ensureProposal: () => number;
    row: LspServerRow;
    resolved: ResolvedServerOk;
    lsp: EngineLsp;
  },
): LanguageServerDecision {
  const peek = peekLanguageServer(rc, input);
  if (peek.action === "start") {
    return { action: "start", ...(peek.digest === undefined ? {} : { digest: peek.digest }) };
  }
  if (peek.action === "asked") return { action: "asked" };
  if (peek.action === "no") return { action: "never" };
  if (peek.action === "would_warn") {
    const sessionId = rc.opts.sessionId ?? rc.runId;
    warnLspOnce(rc, sessionId, peek.ref, peek.message);
    return { action: "never" };
  }
  try {
    holdLspCard(
      rc,
      { nodeId: input.nodeId, toolName: input.toolName, proposalId: input.ensureProposal() },
      peek.item,
      peek.ref,
      peek.card.lines,
      peek.card.lines.join("\n"),
    );
    return { action: "asked" };
  } catch {
    return { action: "never" };
  }
}
