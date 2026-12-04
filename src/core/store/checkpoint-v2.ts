import type { CheckpointManifest, CheckpointSkipped } from "../checkpoints.ts";
import { defaultStateDir } from "../state-dir.ts";
import { snapshotWorkspace, type SnapshotResult } from "./snapshot.ts";

export interface TreeCheckpointInput {
  runId: string;
  label: string;
  rootReal: string;
  stateDir?: string;
  harnessRoot?: string;
  createdAtMs?: number;
  snapshot?: SnapshotResult;
}

export interface TreeCheckpointDraft {
  manifest: CheckpointManifest;
  fileCount: number;
  worldFingerprint: string;
  treeRef: string;
  skipped: CheckpointSkipped;
}

export function buildTreeCheckpoint(input: TreeCheckpointInput): TreeCheckpointDraft {
  const snap =
    input.snapshot ??
    snapshotWorkspace({
      rootReal: input.rootReal,
      stateDir: input.stateDir ?? defaultStateDir(),
      harnessRoot: input.harnessRoot,
    });
  const skipped: CheckpointSkipped = {
    large: snap.skipped.large,
    secret: snap.skipped.secret,
    counts: { large: snap.stats.large, secret: snap.stats.secret, ignored: snap.stats.ignored },
  };
  const manifest: CheckpointManifest = {
    runId: input.runId,
    label: input.label,
    scopedToPaths: false,
    projectRootReal: input.rootReal,
    entries: [],
    treeRef: snap.treeRef,
    harnessRoot: input.harnessRoot ?? null,
    skipped,
    worldFingerprint: snap.treeRef,
    createdAtMs: input.createdAtMs ?? Date.now(),
  };
  return {
    manifest,
    fileCount: snap.stats.files - snap.stats.secret,
    worldFingerprint: snap.treeRef,
    treeRef: snap.treeRef,
    skipped,
  };
}
