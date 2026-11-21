import { createCheckpoint, walkWorkspaceRegularFiles, type CheckpointManifest } from "../../core/checkpoints.ts";
import { readManifest } from "../../core/state-dir.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { matchingGrant, matchingPolicyGrant } from "../../gateway/grant-match.ts";
import type { PolicyGrant } from "../../gateway/policy.ts";
import {
  hashCanonicalPath,
  type Classification,
  type ToolDef,
} from "../../tools/contracts.ts";
import { hashFileSync } from "../../tools/read-set.ts";
import { defaultRegistry, type ToolRegistry } from "../../tools/registry.ts";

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
  if (typeof value === "string" && value.length > 0) target.add(value);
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

export function diffWorkspaceAgainstCheckpoint(opts: {
  stateDir: string | undefined;
  manifestRef: string;
  harnessRoot: string | undefined;
}): string[] {
  const manifest = readManifest<CheckpointManifest>(opts.stateDir, opts.manifestRef);
  const previous = new Map(manifest.entries.map((e) => [e.absHash, e]));
  const seen = new Set<string>();
  const changed: string[] = [];
  const rootReal = manifest.projectRootReal;
  const files: string[] = [];
  walkWorkspaceRegularFiles(rootReal, rootReal, opts.stateDir, opts.harnessRoot, files);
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
}): string {
  const created = createCheckpoint(opts.db, opts.runId, {
    label: "PRE_EXEC",
    projectRoot: opts.projectRoot,
    allowedRoots: opts.allowedRoots,
    stateDir: opts.stateDir,
    harnessRoot: opts.harnessRoot,
  });
  return created.manifestRef;
}

export function taintBlockReason(opts: {
  db: Database;
  runId: string;
  registry: ToolRegistry | undefined;
  projectGrants: readonly PolicyGrant[] | undefined;
  toolName: string;
  args: unknown;
  classification: Classification;
  modelWrittenSize: number;
  landedBefore: readonly string[];
}): string | null {
  if (opts.classification.runsProjectCode !== true) return null;
  if (opts.modelWrittenSize === 0 && opts.landedBefore.length === 0) return null;
  if (
    matchingGrant(
      opts.db,
      opts.runId,
      opts.registry ?? defaultRegistry(),
      opts.toolName,
      opts.args,
      opts.classification,
    ) !== undefined
  ) {
    return null;
  }
  if (
    matchingPolicyGrant(opts.projectGrants ?? [], opts.toolName, opts.args, opts.classification) !==
    undefined
  ) {
    return null;
  }
  return (
    `refusing to run project code after the model changed files without a taint grant ` +
    `(grantKey ${opts.classification.grantKey})`
  );
}
