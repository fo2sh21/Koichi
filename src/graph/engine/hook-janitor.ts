import { join, relative } from "node:path";
import { createTreeCheckpoint } from "../../core/checkpoints.ts";
import { appendEvent } from "../../core/event-log.ts";
import { diffTrees, type TreeChange } from "../../core/store/diff.ts";
import { appendHookChanged, isJanitorFileCreated, type HookChangedFileInput } from "../../core/store/hook-changes.ts";
import { isTreeManifest, loadCheckpointManifest } from "../../core/store/manifest-v2.ts";
import { snapshotWorkspace, type SnapshotResult } from "../../core/store/snapshot.ts";
import { runJanitors, type JanitorResult } from "../../hooks/janitor.ts";
import { hashCanonicalPath } from "../../tools/contracts.ts";
import { rootRealOf } from "../../tools/paths.ts";
import type { ToolDispatchResult } from "../runtime.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import { recordModelWrittenPaths, settleWorkspace, takePostExecCheckpoint } from "./model-written.ts";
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
    if (!rel || rel.startsWith("..") || seen.has(rel)) continue;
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

  let beforeSnap: SnapshotResult;
  let preEventId: number;
  try {
    await settleWorkspace(opts.projectRoot, stateDir);
    beforeSnap = snapshotWorkspace({
      rootReal,
      stateDir,
      harnessRoot: opts.harnessRoot,
      watched: true,
    });
    const preCkpt = createTreeCheckpoint(rc.db, rc.runId, {
      label: "PRE_EXEC",
      rootReal,
      stateDir,
      harnessRoot: opts.harnessRoot,
      snapshot: beforeSnap,
      registry: rcRegistry(rc),
    });
    preEventId = preCkpt.eventId;
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    warnJanitor(rc, `Edit hook did not run because the folder snapshot failed: ${detail}`);
    return null;
  }

  const files = editedFilesFrom(opts.projectRoot, input.toolName, input.verdictAbs, input.output);
  let results: JanitorResult[] = [];
  let interrupted = false;
  try {
    results = await runJanitors(
      hooks.set,
      hooks.launcher,
      {
        event: "edit",
        session: opts.sessionId ?? rc.runId,
        project: opts.projectRoot,
        files,
      },
      { stateDir, ...(opts.signal ? { signal: opts.signal } : {}) },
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

  let changes: TreeChange[] = [];
  try {
    await settleWorkspace(opts.projectRoot, stateDir);
    const postCkpt = takePostExecCheckpoint({
      db: rc.db,
      runId: rc.runId,
      projectRoot: opts.projectRoot,
      allowedRoots: input.allowedRoots,
      stateDir,
      harnessRoot: opts.harnessRoot,
      registry: rcRegistry(rc),
    });
    const postManifest = loadCheckpointManifest(stateDir, postCkpt.manifestRef);
    if (isTreeManifest(postManifest)) {
      changes = diffTrees(stateDir, beforeSnap.treeRef, postManifest.treeRef);
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    warnJanitor(rc, `Edit hook changes could not be checked because the folder snapshot failed: ${detail}`);
  }

  if (changes.length > 0) {
    const changedRels = changes.map((c) => c.rel);
    const recordFiles: HookChangedFileInput[] = [];
    for (const c of changes) {
      const abs = join(rootReal, ...c.rel.split("/"));
      recordModelWrittenPaths(rc.modelWritten, "write_file", abs, {});
      dropFromReadSet(rc.readSet, abs);
      if (c.after?.kind === "s") {
        warnJanitor(rc, `Edit hook changed ${c.rel}, which holds a secret value; its hash was not recorded.`);
        continue;
      }
      const postSha256 = c.after === null ? null : c.after.hash;
      const created = isJanitorFileCreated({
        rel: c.rel,
        before: c.before,
        afterSha256: postSha256,
        beforeSnapshot: beforeSnap,
        changedRels,
      });
      recordFiles.push({
        path: c.rel,
        postSha256,
        ...(created ? { created: true as const } : {}),
      });
    }
    const hookName = results.length === 1 ? results[0]!.name : (results.map((r) => r.name).join(", ") || "janitor");
    const hookHash = results.length > 0 ? results[results.length - 1]!.hash : "0".repeat(64);
    if (recordFiles.length > 0) {
      withLogWriteRetry("hook.changed", () =>
        appendHookChanged(rc.db, rc.runId, {
          hook: hookName,
          hash: hookHash,
          when: "edit",
          files: recordFiles,
          projectRoot: opts.projectRoot,
          stateDir,
          checkpointEventId: preEventId,
        }),
      );
    }
    rc.pendingNotes.push({
      source: "harness",
      item: { kind: "note", text: formatJanitorNote(changedRels) },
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
