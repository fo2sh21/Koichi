import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CheckpointManifest } from "../core/checkpoints.ts";
import { sessionTurnRuns } from "../core/session-projections.ts";
import { MAX_BLOB_BYTES, readBlob, sha256Hex } from "../core/state-dir.ts";
import { diffTrees } from "../core/store/diff.ts";
import { isTreeManifest, loadCheckpointManifest } from "../core/store/manifest-v2.ts";
import { snapshotWorkspace } from "../core/store/snapshot.ts";
import { ERROR_CODES } from "../protocol/errors.ts";
import { containedIn, isSecretPath, isSelfConfigPath, rootRealOf } from "../tools/contracts.ts";
import { isLinkLike, isSkippedDirName, relativeForward } from "../tools/search_common.ts";
import { tooLargeFile, type DiffFileValue } from "./diff-parse.ts";
import { buildAddedFile, buildDeletedFile, buildModifiedFile } from "./diff-unified.ts";
import { jsonRpcError } from "./sessions/errors.ts";
import type { SessionDeps } from "./sessions/turns.ts";

function isTooLarge(abs: string): boolean {
  try {
    const lst = lstatSync(abs);
    return lst.isFile() && lst.nlink === 1 && lst.size > MAX_BLOB_BYTES;
  } catch {
    return false;
  }
}

export interface TurnDiffHelpers {
  readBoundedTextBuffer(abs: string): Buffer | null;
  isSafeRepoRelPath(rel: string, rootReal: string, stateDir: string): boolean;
}

function walkWorkspaceFiles(dirReal: string, rootReal: string, stateDir: string, out: Map<string, string>): void {
  let names: string[];
  try {
    names = readdirSync(dirReal).sort();
  } catch {
    return;
  }
  for (const name of names) {
    if (isSkippedDirName(name)) continue;
    const full = join(dirReal, name);
    let lst;
    try {
      lst = lstatSync(full);
    } catch {
      continue;
    }
    if (isLinkLike(full, lst)) continue;
    if (lst.isDirectory()) {
      let subReal: string;
      try {
        subReal = realpathSync.native(full);
      } catch {
        continue;
      }
      if (containedIn(rootReal, subReal) && !isSecretPath(subReal, stateDir)) {
        walkWorkspaceFiles(subReal, rootReal, stateDir, out);
      }
      continue;
    }
    if (!lst.isFile() || lst.nlink > 1 || lst.size > MAX_BLOB_BYTES) continue;
    if (isSecretPath(full, stateDir) || isSelfConfigPath(full)) continue;
    out.set(relativeForward(full, rootReal), full);
  }
}

function pathPresentOnDisk(abs: string): boolean {
  try {
    lstatSync(abs);
    return true;
  } catch {
    return false;
  }
}

function extractManifestRef(row: { payload: string } | null): string | null {
  if (!row) return null;
  try {
    const ref = (JSON.parse(row.payload) as { manifestRef?: unknown }).manifestRef;
    return typeof ref === "string" ? ref : null;
  } catch {
    return null;
  }
}

function resolveTurnManifestRef(deps: SessionDeps, sessionId: string, turnId: string | undefined): string | null {
  const turnRuns = sessionTurnRuns(deps.db, sessionId);
  if (turnId !== undefined) {
    if (!turnRuns.some((t) => t.runId === turnId)) {
      throw jsonRpcError(ERROR_CODES.not_found, `unknown turn ${turnId} for session ${sessionId}`);
    }
    const row = deps.db
      .query(
        "SELECT e.payload FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.run_id = ? AND c.label = 'PRE_TURN' ORDER BY c.id DESC LIMIT 1",
      )
      .get(turnId) as { payload: string } | null;
    return extractManifestRef(row);
  }
  if (turnRuns.length === 0) return null;
  const row = deps.db
    .query(
      "SELECT e.payload FROM checkpoints c JOIN proj_session_runs r ON r.turn_run_id = c.run_id JOIN events e ON e.id = c.event_id WHERE r.run_id = ? AND c.label = 'PRE_TURN' ORDER BY c.id DESC LIMIT 1",
    )
    .get(sessionId) as { payload: string } | null;
  return extractManifestRef(row);
}

export function diffTurnSource(
  rootReal: string,
  deps: SessionDeps,
  sessionId: string,
  turnId: string | undefined,
  helpers: TurnDiffHelpers,
): DiffFileValue[] {
  const manifestRef = resolveTurnManifestRef(deps, sessionId, turnId);
  if (!manifestRef) return [];
  const manifest = loadCheckpointManifest(deps.stateDir, manifestRef);
  if (isTreeManifest(manifest)) {
    return diffTurnSourceTree(rootReal, deps, manifest.treeRef, manifest.harnessRoot ?? undefined, helpers);
  }
  return diffTurnSourceFiles(rootReal, deps, manifest, helpers);
}

function diffTurnSourceTree(
  rootReal: string,
  deps: SessionDeps,
  treeRef: string,
  harnessRoot: string | undefined,
  helpers: TurnDiffHelpers,
): DiffFileValue[] {
  const snap = snapshotWorkspace({ rootReal, stateDir: deps.stateDir, harnessRoot });
  const out: DiffFileValue[] = [];
  for (const change of diffTrees(deps.stateDir, treeRef, snap.treeRef)) {
    if (change.before?.kind === "s") continue;
    if (!helpers.isSafeRepoRelPath(change.rel, rootReal, deps.stateDir)) continue;
    const abs = resolve(rootReal, change.rel);
    if (!change.before) {
      if (!change.after) continue;
      const curBuf = helpers.readBoundedTextBuffer(abs);
      if (!curBuf) {
        if (isTooLarge(abs)) out.push(tooLargeFile(change.rel, "added"));
        continue;
      }
      out.push(buildAddedFile(change.rel, curBuf.toString("utf8")));
      continue;
    }
    if (!change.after) {
      if (change.before.kind !== "f" || change.before.hash === null) continue;
      const oldBuf = readBlob(deps.stateDir, change.before.hash);
      if (oldBuf.includes(0)) continue;
      out.push(buildDeletedFile(change.rel, oldBuf.toString("utf8")));
      continue;
    }
    if (change.before.kind !== "f" || change.before.hash === null) continue;
    const curBuf = helpers.readBoundedTextBuffer(abs);
    if (!curBuf) {
      if (isTooLarge(abs)) out.push(tooLargeFile(change.rel, "modified"));
      continue;
    }
    if (sha256Hex(curBuf) === change.before.hash) continue;
    const oldBuf = readBlob(deps.stateDir, change.before.hash);
    if (oldBuf.includes(0)) continue;
    const mod = buildModifiedFile(change.rel, oldBuf.toString("utf8"), curBuf.toString("utf8"));
    if (mod) out.push(mod);
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

function diffTurnSourceFiles(
  rootReal: string,
  deps: SessionDeps,
  manifest: CheckpointManifest,
  helpers: TurnDiffHelpers,
): DiffFileValue[] {
  const ckptRootReal = rootRealOf(manifest.projectRootReal) ?? manifest.projectRootReal;
  const diskByRel = new Map<string, string>();
  walkWorkspaceFiles(rootReal, rootReal, deps.stateDir, diskByRel);

  const seenRel = new Set<string>();
  const out: DiffFileValue[] = [];

  for (const entry of manifest.entries) {
    const rel = containedIn(rootReal, entry.abs)
      ? relativeForward(entry.abs, rootReal)
      : containedIn(ckptRootReal, entry.abs)
        ? relativeForward(entry.abs, ckptRootReal)
        : null;
    if (rel === null || !helpers.isSafeRepoRelPath(rel, rootReal, deps.stateDir)) continue;
    seenRel.add(rel);
    const diskAbs = diskByRel.get(rel);
    if (!entry.existed) {
      if (!diskAbs) continue;
      const curBuf = helpers.readBoundedTextBuffer(diskAbs);
      if (!curBuf) continue;
      out.push(buildAddedFile(rel, curBuf.toString("utf8")));
      continue;
    }
    if (!diskAbs) {
      if (pathPresentOnDisk(resolve(rootReal, rel))) continue;
      if (!entry.blobRef) continue;
      const oldBuf = readBlob(deps.stateDir, entry.blobRef);
      if (oldBuf.includes(0)) continue;
      out.push(buildDeletedFile(rel, oldBuf.toString("utf8")));
      continue;
    }
    const curBuf = helpers.readBoundedTextBuffer(diskAbs);
    if (!curBuf) continue;
    if (entry.sha256 !== null && sha256Hex(curBuf) === entry.sha256) continue;
    if (!entry.blobRef) continue;
    const oldBuf = readBlob(deps.stateDir, entry.blobRef);
    if (oldBuf.includes(0)) continue;
    const mod = buildModifiedFile(rel, oldBuf.toString("utf8"), curBuf.toString("utf8"));
    if (mod) out.push(mod);
  }

  if (!manifest.scopedToPaths) {
    for (const [rel, diskAbs] of diskByRel) {
      if (seenRel.has(rel)) continue;
      const curBuf = helpers.readBoundedTextBuffer(diskAbs);
      if (!curBuf) continue;
      out.push(buildAddedFile(rel, curBuf.toString("utf8")));
    }
  }

  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}
