import { isAbsolute, relative } from "node:path";
import { appendEvent } from "../../core/event-log.ts";
import { runJanitors, type JanitorResult } from "../../hooks/janitor.ts";
import { hashCanonicalPath } from "../../tools/contracts.ts";
import { rootRealOf } from "../../tools/paths.ts";
import type { ToolDispatchResult } from "../runtime.ts";
import { recordJanitorChanges, takeJanitorPreSnapshot } from "./hook-janitor-record.ts";
import { reportLspFileChanges } from "./edit-diagnostics.ts";
import type { FileChange } from "../../index/lsp/manager-docs.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import { recordModelWrittenPaths } from "./model-written.ts";
import { finishInterrupted } from "./outcomes.ts";
import { rcRegistry, type RunContext } from "./run-context.ts";
import type { GraphRunOutcome } from "./types.ts";

const JANITOR_EDIT_TOOLS = new Set(["write_file", "edit_file", "hashline_edit", "move_path", "delete_path"]);
const NOTE_MAX_FILES = 10;

function editedFilesFrom(projectRoot: string, toolName: string, verdictAbs: string | undefined, output: unknown): string[] {
  const rootReal = rootRealOf(projectRoot) ?? projectRoot;
  const out = (typeof output === "object" && output !== null ? output : {}) as Record<string, unknown>;
  const raw: string[] = [];
  const push = (val: unknown): void => {
    if (typeof val === "string" && val.length > 0) raw.push(val);
  };
  if (toolName === "move_path") {
    push(out.fromAbs);
    push(out.abs);
    if (Array.isArray(out.movedFiles)) {
      for (const entry of out.movedFiles) {
        if (typeof entry !== "object" || entry === null) continue;
        const rec = entry as Record<string, unknown>;
        push(rec.fromAbs);
        push(rec.toAbs);
      }
    }
  } else if (toolName === "delete_path") {
    push(verdictAbs ?? out.abs);
    if (Array.isArray(out.deletedFiles)) {
      for (const entry of out.deletedFiles) {
        if (typeof entry !== "object" || entry === null) continue;
        push((entry as Record<string, unknown>).abs);
      }
    }
  } else {
    push(verdictAbs ?? out.abs);
  }
  const seen = new Set<string>();
  const rels: string[] = [];
  for (const abs of raw) {
    const rel = relative(rootReal, abs).replaceAll("\\", "/");
    if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel) || seen.has(rel)) continue;
    seen.add(rel);
    rels.push(rel);
  }
  return rels;
}

function formatJanitorNote(rels: readonly string[]): string {
  const shown = rels.slice(0, NOTE_MAX_FILES).join(", ");
  if (rels.length === 1) return `An edit hook changed ${shown}. Read it again before editing.`;
  const extra = rels.length - NOTE_MAX_FILES;
  if (extra > 0) {
    return `An edit hook changed ${rels.length} files: ${shown}, and ${extra} more. Read them again before editing.`;
  }
  return `An edit hook changed ${rels.length} files: ${shown}. Read them again before editing.`;
}

function dropFromReadSet(readSet: Record<string, string>, abs: string): void {
  const absHash = hashCanonicalPath(abs);
  delete readSet[abs];
  for (const key of Object.keys(readSet)) {
    if (hashCanonicalPath(key) === absHash) delete readSet[key];
  }
}

function clearReadSet(readSet: Record<string, string>): void {
  for (const key of Object.keys(readSet)) delete readSet[key];
}

function warnJanitor(rc: RunContext, message: string, extra: Record<string, unknown> = {}): void {
  try {
    withLogWriteRetry("loop.warn.hook_janitor", () =>
      appendEvent(rc.db, rc.runId, "loop.warn", { kind: "hook_janitor", message, ...extra }, { actor: "kernel" }),
    );
  } catch {}
}

/**
 * Runs approved edit janitors after a committed file edit while holding the workspace lease.
 * Records every detected change even if the janitor failed, timed out, or was interrupted.
 */
export async function runEditJanitors(
  rc: RunContext,
  input: {
    toolName: string;
    verdictAbs: string | undefined;
    output: unknown;
    allowedRoots: readonly string[] | undefined;
    approvedEventId: number;
  },
): Promise<{ result: ToolDispatchResult; earlyReturn: GraphRunOutcome } | null> {
  const { opts } = rc;
  const hooks = opts.hooks;
  if (!hooks || !hooks.trustedFolder || opts.mode === "plan" || !opts.stateDir) return null;
  if (!JANITOR_EDIT_TOOLS.has(input.toolName)) return null;

  let approvedCount = 0;
  try {
    approvedCount = hooks.set.look("janitor", { moment: "edit" }).filter((u) => u.state === "approved").length;
  } catch {
    return null;
  }
  if (approvedCount === 0) return null;

  const stateDir = opts.stateDir;
  const rootReal = rootRealOf(opts.projectRoot);
  if (!rootReal) {
    warnJanitor(rc, "Edit hook did not run because the project folder could not be checked.");
    return null;
  }

  const files = editedFilesFrom(opts.projectRoot, input.toolName, input.verdictAbs, input.output);
  if (files.length === 0) return null;

  const onWarn = (message: string, extra?: Record<string, unknown>) => warnJanitor(rc, message, extra);
  const pre = await takeJanitorPreSnapshot({
    db: rc.db,
    runId: rc.runId,
    projectRoot: opts.projectRoot,
    rootReal,
    stateDir,
    harnessRoot: opts.harnessRoot,
    registry: rcRegistry(rc),
    label: "Edit hook",
    onWarn,
  });
  if (!pre) return null;

  const results: JanitorResult[] = [];
  let interrupted = false;
  try {
    await runJanitors(
      hooks.set,
      hooks.launcher,
      {
        event: "edit",
        session: opts.sessionId ?? rc.runId,
        project: opts.projectRoot,
        files,
      },
      { stateDir, ...(opts.signal ? { signal: opts.signal } : {}) },
      results,
    );
  } catch (e) {
    if (opts.signal?.aborted) {
      interrupted = true;
    } else {
      const detail = e instanceof Error ? e.message : String(e);
      warnJanitor(rc, `Edit hook failed unexpectedly: ${detail}`);
    }
  }

  for (const r of results) {
    if (!r.ok) {
      warnJanitor(rc, r.detail ?? `The janitor hook ${r.name} failed.`, {
        hook: r.name,
        hash: r.hash,
        ...(r.outputFile ? { outputFile: r.outputFile } : {}),
      });
    }
  }

  const lspChanges: FileChange[] = [];
  const recorded = await recordJanitorChanges({
    db: rc.db,
    runId: rc.runId,
    when: "edit",
    label: "Edit hook",
    projectRoot: opts.projectRoot,
    rootReal,
    stateDir,
    harnessRoot: opts.harnessRoot,
    allowedRoots: input.allowedRoots,
    registry: rcRegistry(rc),
    beforeSnap: pre.beforeSnap,
    preEventId: pre.preEventId,
    results,
    onWarn,
    onFileChanged: (abs, type) => {
      lspChanges.push({ abs, type });
      recordModelWrittenPaths(rc.modelWritten, "write_file", abs, {});
      dropFromReadSet(rc.readSet, abs);
    },
    onClearReadSet: () => clearReadSet(rc.readSet),
  });
  reportLspFileChanges(rc, lspChanges);

  if (recorded.postFailed) {
    rc.pendingNotes.push({
      source: "harness",
      item: { kind: "note", text: "An edit hook ran, but Koichi could not check what it changed. Read files again before editing." },
    });
  } else if (recorded.changedRels.length > 0) {
    rc.pendingNotes.push({
      source: "harness",
      item: { kind: "note", text: formatJanitorNote(recorded.changedRels) },
    });
  }

  if (interrupted) {
    const msg = "interrupted while running an edit janitor hook";
    const early = finishInterrupted(rc, msg, input.approvedEventId);
    return {
      result: { ok: false, error: msg, earlyOutcome: early },
      earlyReturn: early,
    };
  }
  return null;
}
