import { join } from "node:path";
import { createTreeCheckpoint } from "../../core/checkpoints.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { diffTrees, type TreeChange } from "../../core/store/diff.ts";
import {
  appendHookChanged,
  isJanitorFileCreated,
  type HookChangedFileInput,
  type HookChangedWhen,
} from "../../core/store/hook-changes.ts";
import { isTreeManifest, loadCheckpointManifest } from "../../core/store/manifest-v2.ts";
import { snapshotWorkspace, type SnapshotResult } from "../../core/store/snapshot.ts";
import type { JanitorResult } from "../../hooks/janitor.ts";
import type { ToolRegistry } from "../../tools/registry.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import { settleWorkspace, takePostExecCheckpoint } from "./model-written.ts";

function normRelKey(rel: string): string {
  const slash = rel.replaceAll("\\", "/").replace(/^\/+/, "");
  return process.platform === "win32" ? slash.toLowerCase() : slash;
}

export interface JanitorPreSnapshot {
  readonly beforeSnap: SnapshotResult;
  readonly preEventId: number;
}

export interface TakeJanitorPreSnapshotOptions {
  readonly db: Database;
  readonly runId: string;
  readonly projectRoot: string;
  readonly rootReal: string;
  readonly stateDir: string;
  readonly harnessRoot?: string;
  readonly registry: ToolRegistry;
  readonly label: string;
  readonly onWarn: (message: string, extra?: Record<string, unknown>) => void;
}

export async function takeJanitorPreSnapshot(opts: TakeJanitorPreSnapshotOptions): Promise<JanitorPreSnapshot | null> {
  try {
    await settleWorkspace(opts.projectRoot, opts.stateDir);
    const beforeSnap = snapshotWorkspace({
      rootReal: opts.rootReal,
      stateDir: opts.stateDir,
      harnessRoot: opts.harnessRoot,
      watched: true,
    });
    const preCkpt = createTreeCheckpoint(opts.db, opts.runId, {
      label: "PRE_EXEC",
      rootReal: opts.rootReal,
      stateDir: opts.stateDir,
      harnessRoot: opts.harnessRoot,
      snapshot: beforeSnap,
      registry: opts.registry,
    });
    return { beforeSnap, preEventId: preCkpt.eventId };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    opts.onWarn(`${opts.label} did not run because the folder snapshot failed: ${detail}`);
    return null;
  }
}

export interface RecordJanitorChangesOptions {
  readonly db: Database;
  readonly runId: string;
  readonly when: HookChangedWhen;
  readonly label: string;
  readonly projectRoot: string;
  readonly rootReal: string;
  readonly stateDir: string;
  readonly harnessRoot?: string;
  readonly allowedRoots?: readonly string[];
  readonly registry: ToolRegistry;
  readonly beforeSnap: SnapshotResult;
  readonly preEventId: number;
  readonly results: readonly JanitorResult[];
  readonly onWarn: (message: string, extra?: Record<string, unknown>) => void;
  readonly onFileChanged?: (abs: string, type: "created" | "changed" | "deleted") => void;
  readonly onClearReadSet?: () => void;
}

export interface RecordJanitorChangesResult {
  readonly changedRels: string[];
  readonly postFailed: boolean;
  readonly incomplete: boolean;
}

export async function recordJanitorChanges(opts: RecordJanitorChangesOptions): Promise<RecordJanitorChangesResult> {
  let changes: TreeChange[] = [];
  let postFailed = false;
  let postLargeSet = new Set<string>();
  let postSecretSet = new Set<string>();
  let postSkippedCapped = false;
  try {
    await settleWorkspace(opts.projectRoot, opts.stateDir);
    const postCkpt = takePostExecCheckpoint({
      db: opts.db,
      runId: opts.runId,
      projectRoot: opts.projectRoot,
      allowedRoots: opts.allowedRoots,
      stateDir: opts.stateDir,
      harnessRoot: opts.harnessRoot,
      registry: opts.registry,
    });
    const postManifest = loadCheckpointManifest(opts.stateDir, postCkpt.manifestRef);
    if (postManifest.skipped) {
      postLargeSet = new Set(postManifest.skipped.large.map(normRelKey));
      postSecretSet = new Set(postManifest.skipped.secret.map(normRelKey));
      postSkippedCapped =
        postManifest.skipped.counts.large > postManifest.skipped.large.length ||
        postManifest.skipped.counts.secret > postManifest.skipped.secret.length;
    }
    if (isTreeManifest(postManifest)) {
      changes = diffTrees(opts.stateDir, opts.beforeSnap.treeRef, postManifest.treeRef);
    } else {
      postFailed = true;
    }
  } catch (e) {
    postFailed = true;
    const detail = e instanceof Error ? e.message : String(e);
    opts.onWarn(`${opts.label} changes could not be checked because the folder snapshot failed: ${detail}`);
  }

  const hookName = opts.results.length === 1 ? opts.results[0]!.name : (opts.results.map((r) => r.name).join(", ") || "janitor");
  const hookHash = opts.results.length > 0 ? opts.results[opts.results.length - 1]!.hash : "0".repeat(64);
  const runners = opts.results.length > 0 ? opts.results.map((r) => ({ hook: r.name, hash: r.hash })) : undefined;

  if (postFailed) {
    opts.onClearReadSet?.();
    withLogWriteRetry("hook.changed", () =>
      appendHookChanged(opts.db, opts.runId, {
        hook: hookName,
        hash: hookHash,
        ...(runners ? { hooks: runners } : {}),
        when: opts.when,
        files: [],
        incomplete: true,
        incompleteReason: "post_snapshot_failed",
        projectRoot: opts.projectRoot,
        stateDir: opts.stateDir,
        checkpointEventId: opts.preEventId,
      }),
    );
    return { changedRels: [], postFailed: true, incomplete: true };
  }

  const changedRels = changes.map((c) => c.rel);
  let incomplete = postSkippedCapped;
  if (changes.length > 0 || postSkippedCapped) {
    const recordFiles: HookChangedFileInput[] = [];
    for (const c of changes) {
      const abs = join(opts.rootReal, ...c.rel.split("/"));
      const key = normRelKey(c.rel);
      const changeType = c.before === null ? "created" : c.after === null ? "deleted" : "changed";
      opts.onFileChanged?.(abs, changeType);
      if (c.after?.kind === "s" || postSecretSet.has(key)) {
        incomplete = true;
        recordFiles.push({ path: c.rel, postSha256: null, unknown: true });
        opts.onWarn(`${opts.label} changed ${c.rel}, which holds a secret value; its hash was not recorded.`);
        continue;
      }
      if (c.after === null && postLargeSet.has(key)) {
        incomplete = true;
        recordFiles.push({ path: c.rel, postSha256: null, unknown: true });
        opts.onWarn(`${opts.label} changed ${c.rel}, which is too large to snapshot; its hash was not recorded.`);
        continue;
      }
      const postSha256 = c.after === null ? null : c.after.hash;
      const created = isJanitorFileCreated({
        rel: c.rel,
        before: c.before,
        afterSha256: postSha256,
        beforeSnapshot: opts.beforeSnap,
        changedRels,
      });
      recordFiles.push({
        path: c.rel,
        postSha256,
        ...(created ? { created: true as const } : {}),
      });
    }
    if (postSkippedCapped) opts.onClearReadSet?.();
    if (recordFiles.length > 0 || incomplete) {
      withLogWriteRetry("hook.changed", () =>
        appendHookChanged(opts.db, opts.runId, {
          hook: hookName,
          hash: hookHash,
          ...(runners ? { hooks: runners } : {}),
          when: opts.when,
          files: recordFiles,
          ...(incomplete ? { incomplete: true as const, incompleteReason: postSkippedCapped ? "skipped_list_capped" : "unstored_file" } : {}),
          projectRoot: opts.projectRoot,
          stateDir: opts.stateDir,
          checkpointEventId: opts.preEventId,
        }),
      );
    }
  }
  return { changedRels, postFailed: false, incomplete };
}
