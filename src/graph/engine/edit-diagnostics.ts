import { extname } from "node:path";
import { appendEvent } from "../../core/event-log.ts";
import { DEFAULT_TABLE } from "../../gateway/permissions/table.ts";
import { defaultChooseServerCache, type ChooseServerCache } from "../../index/lsp/choose-cache.ts";
import { formatDiagnostics } from "../../index/lsp/format.ts";
import type { BaselineToken, FileChange, LspFailedEvent } from "../../index/lsp/manager-docs.ts";
import { canonicalRoot } from "../../index/lsp/protocol.ts";
import { isRowEnabled, serverRow } from "../../index/lsp/registry.ts";
import type { ChosenServer } from "../../index/lsp/resolve.ts";
import { OutsideApprovals } from "../../outside/approvals.ts";
import { itemCard } from "../../outside/card.ts";
import { formatLspFailedWarning, languageServerOutsideItem, type EngineLsp } from "../../runtime/lsp-home.ts";
import { hashCanonicalPath, norm } from "../../tools/contracts.ts";
import { cannotStartLanguageServer, decideLanguageServer } from "./language-server-ask.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import { alreadyWarnedOutsideItem, parseOutsideItemRef, wasOutsideItemRefused } from "./outside-open-ask.ts";
import type { RunContext } from "./run-context.ts";

const EDIT_TOOLS = new Set(["write_file", "edit_file", "hashline_edit"]);

export interface EditDiagnosticsSnapshot {
  readonly serverName: string;
  readonly rootReal: string;
  readonly abs: string;
  readonly token: BaselineToken;
}

function alreadyWarnedFailure(rc: RunContext, sessionId: string, name: string, root: string, reason: string): boolean {
  try {
    const rows = rc.db
      .query(
        `SELECT payload FROM events
         WHERE kind = 'loop.warn'
           AND json_extract(payload, '$.kind') = 'lsp_failed'
           AND (run_id = ?1 OR run_id = ?2 OR run_id IN (SELECT turn_run_id FROM proj_session_runs WHERE run_id = ?1))`,
      )
      .all(sessionId, rc.runId) as { payload: string }[];
    const rootHash = hashCanonicalPath(canonicalRoot(root));
    return rows.some((r) => {
      try {
        const p = JSON.parse(r.payload) as Record<string, unknown>;
        return p["server"] === name && p["rootHash"] === rootHash && p["reason"] === reason;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function warnLspFailedOnce(rc: RunContext, event: Pick<LspFailedEvent, "name" | "root" | "reason" | "restarts">): void {
  const sessionId = rc.opts.sessionId ?? rc.runId;
  if (alreadyWarnedFailure(rc, sessionId, event.name, event.root, event.reason)) return;
  try {
    withLogWriteRetry("loop.warn.lsp_failed", () =>
      appendEvent(
        rc.db,
        rc.runId,
        "loop.warn",
        {
          kind: "lsp_failed",
          server: event.name,
          rootHash: hashCanonicalPath(canonicalRoot(event.root)),
          root: event.root,
          reason: event.reason,
          restarts: event.restarts,
          message: formatLspFailedWarning(event),
        },
        { actor: "kernel" },
      ),
    );
  } catch {}
}

export function attachLspFailureWarnings(rc: RunContext): () => void {
  const lsp = rc.opts.lsp;
  if (!lsp) return () => {};
  let rootKey: string;
  try {
    rootKey = norm(canonicalRoot(rc.opts.projectRoot));
  } catch {
    return () => {};
  }
  const emit = (ev: LspFailedEvent): void => {
    try {
      if (norm(canonicalRoot(ev.root)) !== rootKey) return;
      warnLspFailedOnce(rc, ev);
    } catch {}
  };
  try {
    for (const s of lsp.manager.status()) {
      if (s.state === "failed" && norm(canonicalRoot(s.root)) === rootKey) {
        warnLspFailedOnce(rc, {
          name: s.name,
          root: s.root,
          reason: s.lastError ?? "failed",
          restarts: s.restarts,
        });
      }
    }
  } catch {}
  try {
    return lsp.manager.onEvent(emit);
  } catch {
    return () => {};
  }
}

function hasActiveLspForRoot(lsp: EngineLsp, projectRoot: string): boolean {
  try {
    const rootKey = norm(canonicalRoot(projectRoot));
    return lsp.manager.status().some((s) => norm(s.root) === rootKey && (s.state === "ready" || s.state === "starting"));
  } catch {
    return false;
  }
}

function stopDisabledServers(lsp: EngineLsp, rootReal: string): void {
  try {
    const rootKey = norm(rootReal);
    for (const s of lsp.manager.status()) {
      if (norm(s.root) !== rootKey) continue;
      const row = serverRow(s.name);
      if (!lsp.config.enabled || !row || !isRowEnabled(row, lsp.config)) {
        void lsp.manager.stopServer(s.name, rootReal, "disabled").catch(() => undefined);
      }
    }
  } catch {}
}

function fileChangesFromTool(toolName: string, abs: string | undefined, output: unknown): FileChange[] {
  const out = (typeof output === "object" && output !== null ? output : {}) as Record<string, unknown>;
  const changes: FileChange[] = [];
  if (toolName === "move_path") {
    if (typeof out.fromAbs === "string" && out.fromAbs.length > 0) changes.push({ abs: out.fromAbs, type: "deleted" });
    if (typeof out.abs === "string" && out.abs.length > 0) changes.push({ abs: out.abs, type: "created" });
    if (Array.isArray(out.movedFiles)) {
      for (const entry of out.movedFiles) {
        if (typeof entry !== "object" || entry === null) continue;
        const rec = entry as Record<string, unknown>;
        if (typeof rec.fromAbs === "string" && rec.fromAbs.length > 0) changes.push({ abs: rec.fromAbs, type: "deleted" });
        if (typeof rec.toAbs === "string" && rec.toAbs.length > 0) changes.push({ abs: rec.toAbs, type: "created" });
      }
    }
    return changes;
  }
  if (toolName === "delete_path") {
    const target = abs ?? (typeof out.abs === "string" ? out.abs : undefined);
    if (target) changes.push({ abs: target, type: "deleted" });
    if (Array.isArray(out.deletedFiles)) {
      for (const entry of out.deletedFiles) {
        if (typeof entry !== "object" || entry === null) continue;
        const delAbs = (entry as Record<string, unknown>).abs;
        if (typeof delAbs === "string" && delAbs.length > 0) changes.push({ abs: delAbs, type: "deleted" });
      }
    }
    return changes;
  }
  return changes;
}

export function reportLspFileChanges(rc: RunContext, changes: readonly FileChange[]): void {
  try {
    const lsp = rc.opts.lsp;
    if (!lsp || changes.length === 0) return;
    if (!hasActiveLspForRoot(lsp, rc.opts.projectRoot)) return;
    lsp.manager.filesChanged(canonicalRoot(rc.opts.projectRoot), changes);
  } catch {}
}

function sameArgs(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!a || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function hasLiveMatchingServer(lsp: EngineLsp, rootReal: string, chosen: ChosenServer): boolean {
  const rootKey = norm(rootReal);
  return lsp.manager.status().some(
    (s) =>
      s.name === chosen.row.name &&
      norm(s.root) === rootKey &&
      s.state !== "stopped" &&
      s.file === chosen.server.file &&
      sameArgs(s.args, chosen.server.args),
  );
}

function lspWasAsked(rc: RunContext, sessionId: string, name: string, hash: string): boolean {
  try {
    const rows = rc.db
      .query(
        `SELECT payload FROM events
         WHERE kind IN ('run.paused', 'action.held')
           AND (run_id = ?1 OR run_id = ?2 OR run_id IN (SELECT turn_run_id FROM proj_session_runs WHERE run_id = ?1))`,
      )
      .all(sessionId, rc.runId) as { payload: string }[];
    return rows.some((r) => {
      try {
        const payload = JSON.parse(r.payload) as Record<string, unknown>;
        const ref = parseOutsideItemRef(payload["outsideItem"]);
        return ref !== undefined && ref.kind === "language-server" && ref.name === name && ref.hash === hash;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function permModeOf(rc: RunContext): "plan" | "auto" | "smart" | "build" {
  if (rc.opts.mode === "plan") return "plan";
  if (rc.desugared.tier === "auto") return "auto";
  if (rc.opts.smart === true) return "smart";
  return "build";
}

function needsFreshLookup(rc: RunContext, lsp: EngineLsp, rootReal: string, chosen: ChosenServer): boolean {
  if (!isRowEnabled(chosen.row, lsp.config)) return false;
  const stateDir = rc.opts.stateDir;
  if (!stateDir) return false;
  let name: string;
  let hash: string;
  try {
    const item = languageServerOutsideItem(chosen.row.name, rootReal, chosen.server, lsp.definedIn);
    const card = itemCard(item, new OutsideApprovals(stateDir), { projectRoot: rootReal });
    if (card.state === "broken" || card.tooLarge || !card.hash) return false;
    if (card.state === "approved") return true;
    name = item.name;
    hash = card.hash;
  } catch {
    return false;
  }
  const sessionId = rc.opts.sessionId ?? rc.runId;
  if (wasOutsideItemRefused(rc.db, sessionId, rc.runId, "language-server", name, hash)) return false;
  const permMode = permModeOf(rc);
  const cmdValue = rc.opts.permissions?.table[permMode]?.cmd ?? DEFAULT_TABLE[permMode].cmd;
  if (permMode !== "build" && cmdValue !== "ask" && cmdValue !== "review") return true;
  if (rc.opts.attended !== true || rc.opts.sessionId === undefined) {
    return !alreadyWarnedOutsideItem(rc.db, sessionId, rc.runId, "language-server", name, hash);
  }
  return !lspWasAsked(rc, sessionId, name, hash);
}

const plainNoByRc = new WeakMap<RunContext, Set<string>>();

function resolutionKey(rootReal: string, chosen: ChosenServer): string {
  return JSON.stringify([rootReal, chosen.row.name, chosen.server.file, chosen.server.program, chosen.server.args]);
}

function markPlainNo(rc: RunContext, rootReal: string, chosen: ChosenServer): void {
  let keys = plainNoByRc.get(rc);
  if (!keys) {
    keys = new Set();
    plainNoByRc.set(rc, keys);
  }
  keys.add(resolutionKey(rootReal, chosen));
}

function serverToStart(
  rc: RunContext,
  lsp: EngineLsp,
  rootReal: string,
  input: { nodeId: string; toolName: string; ensureProposal: () => number; cache?: ChooseServerCache },
  ext: string,
): ChosenServer | null {
  const cache = input.cache ?? defaultChooseServerCache;
  const ctx = { projectRoot: rootReal, env: lsp.env ?? process.env };
  const decide = (chosen: ChosenServer) =>
    decideLanguageServer(rc, {
      nodeId: input.nodeId,
      toolName: input.toolName,
      ensureProposal: input.ensureProposal,
      row: chosen.row,
      resolved: chosen.server,
      lsp,
    });
  const lookup = cache.get(ext, lsp.config, ctx);
  if (!lookup.chosen) return null;
  if (!lookup.fromCache || hasLiveMatchingServer(lsp, rootReal, lookup.chosen)) {
    const decision = decide(lookup.chosen);
    if (decision === "start") return lookup.chosen;
    if (decision === "never" && lookup.fromCache === false) markPlainNo(rc, rootReal, lookup.chosen);
    return null;
  }
  if (plainNoByRc.get(rc)?.has(resolutionKey(rootReal, lookup.chosen))) return null;
  // A remembered lookup must not start a program, ask a question or warn: the one on disk may have changed since.
  if (!needsFreshLookup(rc, lsp, rootReal, lookup.chosen)) return null;
  const fresh = cache.refresh(ext, lsp.config, ctx);
  if (!fresh) return null;
  const decision = decide(fresh);
  if (decision === "start") return fresh;
  if (decision === "never") markPlainNo(rc, rootReal, fresh);
  return null;
}

export async function beforeEditDiagnostics(
  rc: RunContext,
  input: {
    nodeId: string;
    toolName: string;
    abs: string | undefined;
    ensureProposal: () => number;
    cache?: ChooseServerCache;
  },
): Promise<EditDiagnosticsSnapshot | null> {
  try {
    const lsp = rc.opts.lsp;
    if (!lsp || !input.abs || rc.opts.heldReplay !== undefined) return null;
    if (!EDIT_TOOLS.has(input.toolName)) return null;
    const rootReal = canonicalRoot(rc.opts.projectRoot);
    stopDisabledServers(lsp, rootReal);
    if (cannotStartLanguageServer(rc, lsp)) return null;
    const ext = extname(input.abs);
    if (!ext) return null;
    const chosen = serverToStart(rc, lsp, rootReal, input, ext);
    if (!chosen) return null;
    lsp.manager.touch({
      server: { row: chosen.row, resolved: chosen.server, stateDir: rc.opts.stateDir!, ...(lsp.env ? { env: lsp.env } : {}) },
      root: rootReal,
      abs: input.abs,
    });
    const token = await lsp.manager.before({
      root: rootReal,
      abs: input.abs,
      serverName: chosen.row.name,
      ...(rc.opts.signal ? { signal: rc.opts.signal } : {}),
    });
    if (!token) return null;
    return { serverName: chosen.row.name, rootReal, abs: input.abs, token };
  } catch {
    return null;
  }
}

export async function afterEditDiagnostics(
  rc: RunContext,
  snap: EditDiagnosticsSnapshot | null,
  input: {
    nodeId: string;
    toolName: string;
    abs: string | undefined;
    output: unknown;
    ensureProposal: () => number;
    cache?: ChooseServerCache;
  },
): Promise<unknown> {
  try {
    const lsp = rc.opts.lsp;
    if (!lsp || !rc.opts.stateDir) return input.output;
    const byScript = rc.currentCaller?.kind === "script";

    if (input.toolName === "move_path" || input.toolName === "delete_path") {
      const changes = fileChangesFromTool(input.toolName, input.abs, input.output);
      reportLspFileChanges(rc, changes);
      return input.output;
    }

    if (input.toolName === "read_file") {
      if (rc.opts.heldReplay !== undefined || !input.abs) return input.output;
      const rootReal = canonicalRoot(rc.opts.projectRoot);
      stopDisabledServers(lsp, rootReal);
      if (cannotStartLanguageServer(rc, lsp)) return input.output;
      const ext = extname(input.abs);
      if (!ext) return input.output;
      const chosen = serverToStart(rc, lsp, rootReal, input, ext);
      if (!chosen) return input.output;
      lsp.manager.touch({
        server: { row: chosen.row, resolved: chosen.server, stateDir: rc.opts.stateDir, ...(lsp.env ? { env: lsp.env } : {}) },
        root: rootReal,
        abs: input.abs,
      });
      return input.output;
    }

    if (!EDIT_TOOLS.has(input.toolName)) return input.output;

    const out = (typeof input.output === "object" && input.output !== null ? input.output : {}) as Record<string, unknown>;
    const existedBefore = out.existedBefore;
    if (input.abs) {
      if (existedBefore === false) {
        reportLspFileChanges(rc, [{ abs: input.abs, type: "created" }]);
      } else if (byScript) {
        reportLspFileChanges(rc, [{ abs: input.abs, type: "changed" }]);
      }
    }

    if (byScript || !snap) return input.output;
    const rootReal = canonicalRoot(rc.opts.projectRoot);
    const row = serverRow(snap.serverName);
    if (!lsp.config.enabled || !row || !isRowEnabled(row, lsp.config)) {
      stopDisabledServers(lsp, rootReal);
      return input.output;
    }

    const preSha256 =
      existedBefore === false ? null : typeof out.preSha256 === "string" ? out.preSha256 : undefined;
    const res = await lsp.manager.after(snap.token, {
      abs: snap.abs,
      serverName: snap.serverName,
      ...(rc.opts.signal ? { signal: rc.opts.signal } : {}),
      ...(preSha256 !== undefined ? { preSha256 } : {}),
    });
    const text = res ? formatDiagnostics(res) : null;
    if (!text || typeof input.output !== "object" || input.output === null) return input.output;
    return { ...(input.output as Record<string, unknown>), newProblems: text };
  } catch {
    return input.output;
  }
}
