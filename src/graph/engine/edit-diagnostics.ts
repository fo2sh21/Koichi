import { extname } from "node:path";
import { appendEvent } from "../../core/event-log.ts";
import { defaultChooseServerCache, type ChooseServerCache } from "../../index/lsp/choose-cache.ts";
import { formatDiagnostics } from "../../index/lsp/format.ts";
import type { BaselineToken, FileChange, LspFailedEvent } from "../../index/lsp/manager-docs.ts";
import { canonicalRoot } from "../../index/lsp/protocol.ts";
import { isRowEnabled, serverRow } from "../../index/lsp/registry.ts";
import type { ChosenServer } from "../../index/lsp/resolve.ts";
import { formatLspFailedWarning, type EngineLsp } from "../../runtime/lsp-home.ts";
import { hashCanonicalPath, norm } from "../../tools/contracts.ts";
import {
  cannotStartLanguageServer,
  decideLanguageServer,
  peekLanguageServer,
  type LanguageServerDecision,
} from "./language-server-ask.ts";
import { withLogWriteRetry } from "./log-retry.ts";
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

function hasMatchingServer(lsp: EngineLsp, rootReal: string, chosen: ChosenServer, states: readonly string[]): boolean {
  const rootKey = norm(rootReal);
  return lsp.manager.status().some(
    (s) =>
      s.name === chosen.row.name &&
      norm(s.root) === rootKey &&
      states.includes(s.state) &&
      s.file === chosen.server.file &&
      sameArgs(s.args, chosen.server.args),
  );
}

function hasLiveMatchingServer(lsp: EngineLsp, rootReal: string, chosen: ChosenServer): boolean {
  return hasMatchingServer(lsp, rootReal, chosen, ["ready", "starting"]);
}

function hasDeadMatchingServer(lsp: EngineLsp, rootReal: string, chosen: ChosenServer): boolean {
  return hasMatchingServer(lsp, rootReal, chosen, ["failed", "backoff"]);
}

function withDigest(chosen: ChosenServer, digest: string | undefined): ChosenServer {
  if (chosen.server.fromProject !== true) return chosen;
  const { digest: _ignored, ...base } = chosen.server;
  return { row: chosen.row, server: digest === undefined ? base : { ...base, digest } };
}

function serverToStart(
  rc: RunContext,
  lsp: EngineLsp,
  rootReal: string,
  input: { nodeId: string; toolName: string; ensureProposal: () => number; cache?: ChooseServerCache; fromRead?: boolean },
  ext: string,
): ChosenServer | null {
  const cache = input.cache ?? defaultChooseServerCache;
  const ctx = { projectRoot: rootReal, env: lsp.env ?? process.env };
  const decide = (chosen: ChosenServer): ChosenServer | null => {
    const decision: LanguageServerDecision = decideLanguageServer(rc, {
      nodeId: input.nodeId,
      toolName: input.toolName,
      ensureProposal: input.ensureProposal,
      row: chosen.row,
      resolved: chosen.server,
      lsp,
    });
    if (decision.action !== "start") return null;
    return withDigest(chosen, decision.digest);
  };
  const lookup = cache.get(ext, lsp.config, ctx);
  if (!lookup.chosen) return null;
  if (!lookup.fromCache || hasLiveMatchingServer(lsp, rootReal, lookup.chosen)) {
    return decide(lookup.chosen);
  }
  if (hasDeadMatchingServer(lsp, rootReal, lookup.chosen)) {
    const remembered = peekLanguageServer(rc, { row: lookup.chosen.row, resolved: lookup.chosen.server, lsp });
    if (input.fromRead === true && remembered.action === "start") return withDigest(lookup.chosen, remembered.digest);
    return null;
  }
  // A remembered lookup must not start a program, ask a question or warn: the one on disk may have changed since.
  const remembered = peekLanguageServer(rc, { row: lookup.chosen.row, resolved: lookup.chosen.server, lsp });
  if (remembered.action === "no" || remembered.action === "asked") return null;
  const fresh = cache.refresh(ext, lsp.config, ctx);
  if (!fresh) return null;
  return decide(fresh);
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
      const chosen = serverToStart(rc, lsp, rootReal, { ...input, fromRead: true }, ext);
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
