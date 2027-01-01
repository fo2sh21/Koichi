import type { ToolRegistry } from "../../tools/registry.ts";
import type { VerifierInput } from "../../core/verifier-record/record.ts";
import { isTestCommand, parseTestCounts } from "../../core/verifier-record/test-command.ts";
import {
  createCheckpoint,
  walkWorkspaceRegularFiles,
  type CheckpointManifest,
  type CreatedCheckpoint,
} from "../../core/checkpoints.ts";
import { defaultStateDir } from "../../core/state-dir.ts";
import { diffTrees } from "../../core/store/diff.ts";
import { isTreeManifest, loadCheckpointManifest } from "../../core/store/manifest-v2.ts";
import { snapshotWorkspace } from "../../core/store/snapshot.ts";
import { noteWorkspaceWrite, settleWorkspaceWatcher } from "../../core/store/watcher.ts";
import { rootRealOf } from "../../tools/paths.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { hashCanonicalPath, type Classification, type ToolDef } from "../../tools/contracts.ts";
import { hashFileSync } from "../../tools/read-set.ts";
import { join } from "node:path";

const MODEL_WRITING_TOOLS = new Set(["write_file", "edit_file", "move_path", "delete_path"]);

export function isForegroundRunCmdArgs(args: unknown): boolean {
  if (typeof args !== "object" || args === null) return false;
  const rec = args as Record<string, unknown>;
  return (
    typeof rec.command === "string" &&
    rec.background === undefined &&
    typeof rec.readHandle !== "string" &&
    typeof rec.stopHandle !== "string"
  );
}

export function shouldCheckpointWorkspace(
  def: { checkpointWorkspace?: boolean; classify?: ToolDef["classify"] },
  args: unknown,
  projectRoot: string,
  classification: Classification | undefined,
): boolean {
  if (def.checkpointWorkspace !== true) return false;
  if (def.classify) {
    try {
      return def.classify(args, { projectRoot }).readOnly !== true;
    } catch {
      return true;
    }
  }
  return classification?.readOnly !== true;
}

function addAbs(target: Set<string>, value: unknown): void {
  if (typeof value === "string" && value.length > 0) {
    target.add(value);
    noteWorkspaceWrite(value);
  }
}

function addMovedRecords(target: Set<string>, records: unknown, fromKey: string, toKey: string): void {
  if (!Array.isArray(records)) return;
  for (const entry of records) {
    if (typeof entry !== "object" || entry === null) continue;
    const rec = entry as Record<string, unknown>;
    addAbs(target, rec[fromKey]);
    addAbs(target, rec[toKey]);
  }
}

export function recordModelWrittenPaths(
  target: Set<string>,
  toolName: string,
  verdictAbs: string | null | undefined,
  output: unknown,
): void {
  if (!MODEL_WRITING_TOOLS.has(toolName)) return;
  const out = (
    typeof output === "object" && output !== null ? output : {}
  ) as Record<string, unknown>;
  if (toolName === "move_path") {
    addAbs(target, out.fromAbs);
    addAbs(target, out.abs);
    addMovedRecords(target, out.movedFiles, "fromAbs", "toAbs");
    return;
  }
  if (toolName === "delete_path") {
    addMovedRecords(target, out.deletedFiles, "abs", "abs");
    return;
  }
  addAbs(target, verdictAbs ?? out.abs);
}

export async function settleWorkspace(projectRoot: string, stateDir: string | undefined): Promise<void> {
  await settleWorkspaceWatcher(rootRealOf(projectRoot), stateDir ?? defaultStateDir());
}

export function takePostExecCheckpoint(opts: {
  db: Database;
  runId: string;
  projectRoot: string;
  allowedRoots: readonly string[] | undefined;
  stateDir?: string;
  harnessRoot?: string;
  verifier?: VerifierInput;
  registry: ToolRegistry;
}): CreatedCheckpoint {
  return createCheckpoint(opts.db, opts.runId, {
    label: opts.verifier ? "POST_VERIFIER" : "POST_EXEC",
    ...(opts.verifier ? { verifier: opts.verifier } : {}),
    registry: opts.registry,
    projectRoot: opts.projectRoot,
    allowedRoots: opts.allowedRoots,
    stateDir: opts.stateDir,
    harnessRoot: opts.harnessRoot,
  });
}

export function diffPrePostTreeChanges(opts: {
  stateDir: string | undefined;
  preManifestRef: string;
  postTree: string;
}): Array<{ abs: string; type: "created" | "changed" | "deleted" }> | null {
  try {
    const pre = loadCheckpointManifest(opts.stateDir, opts.preManifestRef);
    if (!isTreeManifest(pre)) return null;
    return diffTrees(opts.stateDir, pre.treeRef, opts.postTree).map((c) => ({
      abs: join(pre.projectRootReal, ...c.rel.split("/")),
      type: c.before === null ? "created" : c.after === null ? "deleted" : "changed",
    }));
  } catch {
    return null;
  }
}

export function diffPrePostTrees(opts: {
  stateDir: string | undefined;
  preManifestRef: string;
  postTree: string;
}): string[] | null {
  return diffPrePostTreeChanges(opts)?.map((c) => c.abs) ?? null;
}
export function diffWorkspaceAgainstCheckpoint(opts: {
  stateDir: string | undefined;
  manifestRef: string;
  harnessRoot: string | undefined;
}): string[] {
  const manifest = loadCheckpointManifest(opts.stateDir, opts.manifestRef);
  if (isTreeManifest(manifest)) {
    const snap = snapshotWorkspace({
      rootReal: manifest.projectRootReal,
      stateDir: opts.stateDir ?? defaultStateDir(),
      harnessRoot: manifest.harnessRoot ?? undefined,
    });
    return diffTrees(opts.stateDir, manifest.treeRef, snap.treeRef).map((c) =>
      join(manifest.projectRootReal, ...c.rel.split("/")),
    );
  }
  return diffWorkspaceAgainstFileManifest(opts.stateDir, opts.harnessRoot, manifest);
}

function diffWorkspaceAgainstFileManifest(
  stateDir: string | undefined,
  harnessRoot: string | undefined,
  manifest: CheckpointManifest,
): string[] {
  const previous = new Map(manifest.entries.map((e) => [e.absHash, e]));
  const seen = new Set<string>();
  const changed: string[] = [];
  const rootReal = manifest.projectRootReal;
  const files: string[] = [];
  walkWorkspaceRegularFiles(rootReal, rootReal, stateDir, harnessRoot, files);
  for (const abs of files) {
    const absHash = hashCanonicalPath(abs);
    seen.add(absHash);
    const prev = previous.get(absHash);
    if (!prev || !prev.existed || prev.sha256 === null) {
      if (!prev || !prev.existed) changed.push(abs);
      continue;
    }
    const now = hashFileSync(abs);
    if (now === null || now !== prev.sha256) changed.push(abs);
  }
  for (const entry of manifest.entries) {
    if (entry.existed && !seen.has(entry.absHash)) changed.push(entry.abs);
  }
  return changed;
}

export function takePreExecCheckpoint(opts: {
  db: Database;
  runId: string;
  projectRoot: string;
  allowedRoots: readonly string[] | undefined;
  stateDir: string | undefined;
  harnessRoot: string | undefined;
  registry: ToolRegistry;
}): string {
  const created = createCheckpoint(opts.db, opts.runId, {
    label: "PRE_EXEC",
    registry: opts.registry,
    projectRoot: opts.projectRoot,
    allowedRoots: opts.allowedRoots,
    stateDir: opts.stateDir,
    harnessRoot: opts.harnessRoot,
  });
  return created.manifestRef;
}

export function testCommandVerifier(toolName: string, args: unknown, output: unknown, failed: boolean): VerifierInput | undefined {
  if (toolName !== "run_cmd" || !isForegroundRunCmdArgs(args)) return undefined;
  const command = (args as { command?: unknown }).command;
  if (typeof command !== "string" || !isTestCommand(command)) return undefined;
  const out = (typeof output === "object" && output !== null ? output : {}) as { exitCode?: unknown; output?: unknown };
  const text = typeof out.output === "string" ? out.output : "";
  return {
    ok: !failed && out.exitCode === 0,
    kind: "test_command",
    command,
    counts: text ? parseTestCounts(text) : null,
  };
}
