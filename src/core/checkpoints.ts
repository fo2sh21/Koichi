import type { SqlDb as Database } from "./sqlite.ts";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { hasMultiPathOutput, multiPathWrites, unscrubHomeDir } from "./checkpoint-multipath.ts";
import { buildTreeCheckpoint } from "./store/checkpoint-v2.ts";
import { acquireStoreShared } from "./store/store-lease.ts";
import { snapshotWorkspace, type SnapshotResult } from "./store/snapshot.ts";
import { findExternalEdits, recordExternalEditCheckpoint } from "./store/external-edits.ts";
import { sessionTurnRuns } from "./session-projections.ts";
import { loadCheckpointManifest } from "./store/manifest-v2.ts";
import { triggerForLabel, type CheckpointTrigger } from "./checkpoint-columns.ts";
import { APP_DIR, LEGACY_APP_DIRS } from "./app-name.ts";
import { appendEvent, finishRun, getRollbackIntervals, isSeqRolledBack, readRun, withEventTransaction } from "./event-log.ts";
import { acquireWorkspaceLease, capturePauseSnapshot, releaseWorkspaceLease, type AcquiredWorkspaceLease } from "./lease.ts";
import { containsSecretValue, defaultStateDir, MAX_BLOB_BYTES, readBlob, readManifest, sha256Hex, storeBlob, writeManifest, writeTmpThenRename } from "./state-dir.ts";
import {
  containedIn,
  hashCanonicalPath,
  isSecretPath,
  isSelfConfigPath,
  norm,
  resolveInAllowedRoots,
  rootRealOf,
  verifyCanonicalExistingChain,
  type Reversibility,
} from "../tools/contracts.ts";
import { defaultRegistry, type ToolRegistry } from "../tools/registry.ts";
import { check, type ConstraintSpec, type PlanEnvelope } from "../gateway/gateway.ts";

const realpath = realpathSync.native;
const IGNORED_DIRS = new Set([".git", "node_modules", APP_DIR, ...LEGACY_APP_DIRS]);

export interface CheckpointFileEntry {
  abs: string;
  absHash: string;
  existed: boolean;
  sha256: string | null;
  size: number | null;
  mtimeMs: number | null;
  blobRef: string | null;
  excludedReason?: "secret_value_pattern";
}

export interface CheckpointSkipped {
  large: string[];
  secret: string[];
  counts: { large: number; secret: number; ignored: number };
}

export interface CheckpointManifest {
  runId: string;
  label: string;
  scopedToPaths: boolean;
  projectRootReal: string;
  entries: CheckpointFileEntry[];
  worldFingerprint: string;
  createdAtMs: number;
  treeRef?: string;
  harnessRoot?: string | null;
  skipped?: CheckpointSkipped;
}

export interface CreateCheckpointOptions {
  label?: string;
  trigger?: CheckpointTrigger;
  projectRoot: string;
  allowedRoots?: readonly string[];
  paths?: readonly string[];
  reversible?: boolean;
  stateDir?: string;
  harnessRoot?: string;
  /** Internal (rollback): scopes even an empty `paths`, so an empty plan doesn't walk the whole workspace. */
  explicitScope?: boolean;
  /** Internal (rollback only): marks this as the PRE_RESTORE of that checkpoint. Users can't set the label. */
  preRestoreFor?: number;
  inheritEntries?: readonly CheckpointFileEntry[];
}

export interface CreatedCheckpoint {
  checkpointId: number;
  eventId: number;
  seq: number;
  manifestRef: string;
  worldFingerprint: string;
  fileCount: number;
}

export function walkWorkspaceRegularFiles(
  dirReal: string,
  rootReal: string,
  stateDir: string | undefined,
  harnessRoot: string | undefined,
  out: string[],
): void {
  let entries: string[];
  try {
    entries = readdirSync(dirReal);
  } catch {
    return;
  }
  for (const name of entries) {
    if (IGNORED_DIRS.has(name.toLowerCase())) continue;
    const full = join(dirReal, name);
    try {
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        const subReal = realpath(full);
        if (containedIn(rootReal, subReal)) {
          walkWorkspaceRegularFiles(subReal, rootReal, stateDir, harnessRoot, out);
        }
        continue;
      }
      if (!lst.isFile() || lst.nlink > 1 || lst.size > MAX_BLOB_BYTES) continue;
      if (isSecretPath(full, stateDir) || isSelfConfigPath(full, harnessRoot)) continue;
      out.push(full);
    } catch {}
  }
}

export function createTreeCheckpoint(
  db: Database,
  runId: string,
  opts: {
    label: string;
    rootReal: string;
    trigger?: CheckpointTrigger;
    reversible?: boolean;
    stateDir?: string;
    harnessRoot?: string;
    snapshot?: SnapshotResult;
  },
): CreatedCheckpoint {
  const storeLease = acquireStoreShared(opts.stateDir ?? defaultStateDir());
  try {
    return commitTreeCheckpoint(db, runId, opts);
  } finally {
    storeLease.release();
  }
}

function commitTreeCheckpoint(
  db: Database,
  runId: string,
  opts: Parameters<typeof createTreeCheckpoint>[2],
): CreatedCheckpoint {
  const draft = buildTreeCheckpoint({
    runId,
    label: opts.label,
    rootReal: opts.rootReal,
    stateDir: opts.stateDir,
    harnessRoot: opts.harnessRoot,
    snapshot: opts.snapshot,
  });
  const { manifest, fileCount, worldFingerprint, treeRef, skipped } = draft;
  const manifestRef = writeManifest(opts.stateDir, manifest);
  const reversibleInt = opts.reversible === false ? 0 : 1;
  const { ev, row } = withEventTransaction(db, () => {
    const ev = appendEvent(
      db,
      runId,
      "checkpoint.created",
      {
        label: opts.label,
        manifestRef,
        worldFingerprint,
        fileCount,
        scopedToPaths: false,
        reversible: reversibleInt === 1,
        treeRef,
      },
      { actor: "kernel" },
    );
    db.query(
      "INSERT INTO checkpoints (run_id, label, event_id, reversible, trigger, tree_ref, skipped) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      runId,
      opts.label,
      ev.id,
      reversibleInt,
      opts.trigger ?? triggerForLabel(opts.label),
      treeRef,
      JSON.stringify(skipped),
    );
    const row = db.query("SELECT id FROM checkpoints WHERE run_id = ? AND event_id = ?").get(runId, ev.id) as {
      id: number;
    };
    return { ev, row };
  });
  return {
    checkpointId: row.id,
    eventId: ev.id,
    seq: ev.seq,
    manifestRef,
    worldFingerprint,
    fileCount,
  };
}

export function createCheckpoint(
  db: Database,
  runId: string,
  opts: CreateCheckpointOptions,
): CreatedCheckpoint {
  const rootReal = rootRealOf(opts.projectRoot);
  if (!rootReal) throw new Error(`checkpoint projectRoot unreachable: ${opts.projectRoot}`);

  if (opts.preRestoreFor === undefined && opts.label?.startsWith("PRE_RESTORE_")) {
    throw new Error(`checkpoint label prefix PRE_RESTORE_ is reserved for rollback: ${opts.label}`);
  }
  const label = opts.preRestoreFor !== undefined ? `PRE_RESTORE_${opts.preRestoreFor}` : (opts.label ?? `ckpt-${Date.now()}`);
  const inherited = new Map((opts.inheritEntries ?? []).map((e) => [e.absHash, e]));
  const scopedToPaths = Boolean(opts.paths && (opts.explicitScope || opts.paths.length > 0));
  if (!scopedToPaths && opts.inheritEntries === undefined) {
    if (label === "PRE_TURN") {
      const turnLease = acquireStoreShared(opts.stateDir ?? defaultStateDir());
      try {
        const snap = snapshotWorkspace({
          rootReal,
          stateDir: opts.stateDir ?? defaultStateDir(),
          harnessRoot: opts.harnessRoot,
        });
        try {
          const sess = db
            .query("SELECT run_id FROM proj_session_runs WHERE turn_run_id = ?")
            .get(runId) as { run_id: string } | null;
          const runIds = sess ? sessionTurnRuns(db, sess.run_id).map((t) => t.runId) : [runId];
          const found = findExternalEdits(db, {
            runIds,
            projectRoot: opts.projectRoot,
            stateDir: opts.stateDir ?? defaultStateDir(),
            nowTree: snap.treeRef,
          });
          if (found.paths.length > 0) {
            try {
              recordExternalEditCheckpoint(db, runId, {
                rootReal,
                stateDir: opts.stateDir,
                harnessRoot: opts.harnessRoot,
                snapshot: snap,
                paths: found.paths,
              });
            } catch {}
          }
        } catch {}
        return createTreeCheckpoint(db, runId, {
          label,
          rootReal,
          trigger: opts.trigger,
          reversible: opts.reversible,
          stateDir: opts.stateDir,
          harnessRoot: opts.harnessRoot,
          snapshot: snap,
        });
      } catch {
      } finally {
        turnLease.release();
      }
    }
    return createTreeCheckpoint(db, runId, {
      label,
      rootReal,
      trigger: opts.trigger,
      reversible: opts.reversible,
      stateDir: opts.stateDir,
      harnessRoot: opts.harnessRoot,
    });
  }
  const candidateFiles: string[] = [];

  if (scopedToPaths && opts.paths) {
    for (const p of opts.paths) {
      const resolved = resolveInAllowedRoots(opts.projectRoot, opts.allowedRoots ?? [], p);
      if (resolved.status === "ok") {
        let dirWalk: string[] | null = null;
        try {
          const lst = lstatSync(resolved.abs);
          if (!lst.isSymbolicLink() && lst.isDirectory()) dirWalk = [];
        } catch {}
        if (dirWalk) {
          walkWorkspaceRegularFiles(resolved.abs, rootReal, opts.stateDir, opts.harnessRoot, dirWalk);
          candidateFiles.push(...dirWalk);
        } else {
          candidateFiles.push(resolved.abs);
        }
      } else if (resolved.status === "missing") {
        candidateFiles.push(resolved.candidateAbs);
      }
    }
  } else {
    walkWorkspaceRegularFiles(rootReal, rootReal, opts.stateDir, opts.harnessRoot, candidateFiles);
  }

  const uniqueFiles = Array.from(new Set(candidateFiles)).sort((a, b) => norm(a).localeCompare(norm(b)));
  const entries: CheckpointFileEntry[] = [];

  for (const abs of uniqueFiles) {
    if (isSecretPath(abs, opts.stateDir) || isSelfConfigPath(abs, opts.harnessRoot)) continue;
    const absHash = hashCanonicalPath(abs);
    const kept = inherited.get(absHash);
    if (kept) {
      entries.push(kept);
      continue;
    }
    if (!existsSync(abs)) {
      entries.push({
        abs,
        absHash,
        existed: false,
        sha256: null,
        size: null,
        mtimeMs: null,
        blobRef: null,
      });
      continue;
    }
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink > 1 || lst.size > MAX_BLOB_BYTES) continue;
    const st = statSync(abs);
    const buf = readFileSync(abs);
    if (buf.includes(0)) continue;
    const fileSha = sha256Hex(buf);
    if (containsSecretValue(buf.toString("utf8"))) {
      entries.push({
        abs,
        absHash,
        existed: true,
        sha256: fileSha,
        size: st.size,
        mtimeMs: st.mtimeMs,
        blobRef: null,
        excludedReason: "secret_value_pattern",
      });
      continue;
    }
    const blobRef = storeBlob(opts.stateDir, buf, {
      sourcePath: abs,
      harnessRootReal: opts.harnessRoot,
    });
    entries.push({
      abs,
      absHash,
      existed: true,
      sha256: blobRef,
      size: st.size,
      mtimeMs: st.mtimeMs,
      blobRef,
    });
  }

  const worldFingerprint = sha256Hex(
    JSON.stringify(entries.map((e) => ({ absHash: e.absHash, existed: e.existed, sha256: e.sha256, size: e.size }))),
  );

  const manifest: CheckpointManifest = {
    runId,
    label,
    scopedToPaths,
    projectRootReal: rootReal,
    entries,
    worldFingerprint,
    createdAtMs: Date.now(),
  };

  const manifestRef = writeManifest(opts.stateDir, manifest);
  const reversibleInt = opts.reversible === false ? 0 : 1;

  const { ev, row } = withEventTransaction(db, () => {
    const ev = appendEvent(
      db,
      runId,
      "checkpoint.created",
      {
        label,
        manifestRef,
        worldFingerprint,
        fileCount: entries.length,
        scopedToPaths,
        reversible: reversibleInt === 1,
        ...(opts.preRestoreFor !== undefined ? { preRestoreFor: opts.preRestoreFor } : {}),
      },
      { actor: "kernel" },
    );
    db.query("INSERT INTO checkpoints (run_id, label, event_id, reversible, trigger) VALUES (?, ?, ?, ?, ?)").run(
      runId,
      label,
      ev.id,
      reversibleInt,
      opts.trigger ?? triggerForLabel(label),
    );
    const row = db.query("SELECT id FROM checkpoints WHERE run_id = ? AND event_id = ?").get(runId, ev.id) as {
      id: number;
    };
    return { ev, row };
  });

  return {
    checkpointId: row.id,
    eventId: ev.id,
    seq: ev.seq,
    manifestRef,
    worldFingerprint,
    fileCount: entries.length,
  };
}

export interface NodeCompensateSpec {
  description: string;
  tool?: string;
  args?: Record<string, unknown>;
}

export type NodeCompensatorFn = (comp: NodeCompensateSpec, payload: unknown) => Promise<void> | void;

export interface RollbackOptions {
  projectRoot: string;
  allowedRoots?: readonly string[];
  stateDir?: string;
  harnessRoot?: string;
  existingLease?: AcquiredWorkspaceLease | null;
  force?: boolean;
  humanApprovalId?: string;
  constraints?: readonly ConstraintSpec[];
  nodeCompensators?: ReadonlyMap<string, NodeCompensatorFn>;
  registry?: ToolRegistry;
}

export interface RollbackResult {
  ok: boolean;
  blocked?: boolean;
  reason?: string;
  rolledBackAfterSeq?: number;
  restoredPaths?: string[];
}

interface PostCheckpointWrite {
  eventId: number;
  seq: number;
  tool: string;
  reversibility: Reversibility;
  abs: string;
  absHash: string;
  existedBefore: boolean;
  preSha256: string | null;
  postSha256: string;
  backupBlobRef: string | null;
  expectAbsent: boolean;
  createdDirs: string[];
  rawOutput: unknown;
}

// existsSync follows links, so a dangling link would read as "absent" and skip the drift check.
function pathPresent(abs: string): boolean {
  try {
    lstatSync(abs);
    return true;
  } catch {
    return false;
  }
}

function restoreSingleFileSafe(
  rootReal: string,
  allowedRoots: readonly string[],
  targetAbs: string,
  contentBuf: Buffer,
): void {
  const allRoots = [rootReal, ...allowedRoots.map((r) => rootRealOf(r)).filter((x): x is string => Boolean(x))];
  const matchedRoot = allRoots.find((r) => containedIn(r, targetAbs));
  if (!matchedRoot) {
    throw new Error(`rollback target ${targetAbs} is outside all allowed roots`);
  }
  const parentTarget = dirname(targetAbs);
  const relParent = parentTarget.slice(matchedRoot.length).replace(/^[/\\]+/, "");
  const segments = relParent.length > 0 ? relParent.split(/[/\\]/) : [];
  let curDir = matchedRoot;
  for (const seg of segments) {
    const nextDir = join(curDir, seg);
    if (!existsSync(nextDir)) {
      mkdirSync(nextDir, 0o755);
    }
    const lst = lstatSync(nextDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`rollback refuses symlink or non-directory parent segment: ${seg}`);
    }
    curDir = realpath(nextDir);
  }
  if (existsSync(targetAbs)) {
    const lstLeaf = lstatSync(targetAbs);
    if (lstLeaf.isSymbolicLink() || lstLeaf.isDirectory() || lstLeaf.nlink > 1) {
      throw new Error(`rollback refuses symlink, directory, or hardlink target: ${targetAbs}`);
    }
  }
  const tmpPath = join(curDir, `.rollback-${randomBytes(8).toString("hex")}.tmp`);
  writeTmpThenRename(tmpPath, targetAbs, contentBuf, 0o644);
}

export async function rollbackToCheckpoint(
  db: Database,
  runId: string,
  checkpointId: number,
  opts: RollbackOptions,
): Promise<RollbackResult> {
  const registry = opts.registry ?? defaultRegistry();
  const ckptRow = db
    .query("SELECT id, run_id, label, event_id, reversible, expired_at FROM checkpoints WHERE id = ? AND run_id = ?")
    .get(checkpointId, runId) as {
    id: number;
    run_id: string;
    label: string;
    event_id: number;
    reversible: number;
    expired_at: string | null;
  } | null;

  if (!ckptRow) {
    throw new Error(`checkpoint ${checkpointId} not found for run ${runId}`);
  }

  const events = readRun(db, runId);
  const plannedThroughSeq = events.length > 0 ? events[events.length - 1]!.seq : -1;
  const ckptEvent = events.find((e) => e.id === ckptRow.event_id);
  if (!ckptEvent) {
    throw new Error(`checkpoint event ${ckptRow.event_id} missing for checkpoint ${checkpointId}`);
  }

  const ckptPayload = JSON.parse(ckptEvent.payload) as { manifestRef?: string };
  if (!ckptPayload.manifestRef) {
    throw new Error(`checkpoint ${checkpointId} has no manifestRef`);
  }

  const emitBlocked = (reason: string): RollbackResult => {
    appendEvent(db, runId, "rollback.blocked", { checkpointId, reason }, { actor: "kernel" });
    const runRow = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
    if (
      runRow &&
      !["succeeded", "failed", "cancelled", "timed_out", "interrupted", "paused", "done_unverified"].includes(runRow.status)
    ) {
      if (opts.stateDir) {
        let pausePaths: string[] = [];
        try {
          pausePaths = manifest.entries.map((e) => e.abs);
        } catch {
          pausePaths = [];
        }
        capturePauseSnapshot(
          db,
          runId,
          pausePaths,
          opts.stateDir,
          opts.harnessRoot,
        );
      }
      finishRun(
        db,
        runId,
        "run.paused",
        { reason: "awaiting-ask", detail: `rollback blocked: ${reason}`, checkpointId },
        "paused",
        { actor: "kernel" },
      );
    }
    return { ok: false, blocked: true, reason };
  };

  let manifest: CheckpointManifest;
  try {
    manifest = ckptRow.expired_at
      ? readManifest<CheckpointManifest>(opts.stateDir, ckptPayload.manifestRef)
      : loadCheckpointManifest(opts.stateDir, ckptPayload.manifestRef);
  } catch (e) {
    return emitBlocked(
      `checkpoint ${checkpointId} manifest/tree unavailable: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const ckptByHash = new Map<string, CheckpointFileEntry>(manifest.entries.map((e) => [e.absHash, e]));

  if (ckptRow.reversible === 0) {
    return emitBlocked(`checkpoint ${checkpointId} is marked irreversible`);
  }

  if (ckptRow.expired_at !== null && ckptRow.expired_at !== undefined) {
    return emitBlocked(`checkpoint ${checkpointId} expired`);
  }

  const allRootReals = [
    manifest.projectRootReal,
    ...(opts.allowedRoots ?? []).map((r) => rootRealOf(r)).filter((x): x is string => Boolean(x)),
  ];
  const findMatchedRootReal = (absPath: string): string =>
    allRootReals.find((r) => containedIn(r, absPath)) ?? manifest.projectRootReal;

  const intervals = getRollbackIntervals(events);
  const postEvents = events.filter((e) => e.seq > ckptEvent.seq && !isSeqRolledBack(e.seq, intervals));
  for (const e of postEvents) {
    if (e.kind === "unconfirmed_effect") {
      return emitBlocked(`post-checkpoint unconfirmed_effect (event ${e.id}) blocks rollback`);
    }
  }
  // A PRE_RESTORE for this checkpoint that no rollback.completed claims means an earlier attempt
  // died after touching disk. Its restored bytes are not drift, and its finished compensations must not re-run.
  const completedPreRestoreSeqs = new Set(intervals.flatMap((iv) => iv.preservedSeqs ?? []));
  const interruptedPreRestore = postEvents.findLast((e) => {
    if (e.kind !== "checkpoint.created" || e.actor !== "kernel" || completedPreRestoreSeqs.has(e.seq)) return false;
    try {
      // Match the internal marker, never the label: a user can set the label.
      return (JSON.parse(e.payload) as { preRestoreFor?: number }).preRestoreFor === checkpointId;
    } catch {
      return false;
    }
  });
  const interruptedRollback = interruptedPreRestore !== undefined;
  const compensatedSeqs = new Set<number>();
  const compensatedAbsHashes = new Set<string>();
  if (interruptedRollback) {
    for (const e of postEvents) {
      if (e.kind !== "compensation.succeeded") continue;
      try {
        const parsed = JSON.parse(e.payload) as { targetSeq?: number; absHash?: string | null };
        if (typeof parsed.targetSeq === "number") compensatedSeqs.add(parsed.targetSeq);
        if (typeof parsed.absHash === "string") compensatedAbsHashes.add(parsed.absHash);
      } catch {}
    }
  }

  const nodeCompensateMap = new Map<string, NodeCompensateSpec>();
  interface RawManifestNodeLike {
    id?: string;
    compensate?: NodeCompensateSpec;
    bodyNodes?: readonly RawManifestNodeLike[];
  }
  const collectNodeCompensates = (nodes: readonly RawManifestNodeLike[] | undefined) => {
    if (!Array.isArray(nodes)) return;
    for (const n of nodes) {
      if (n.id && n.compensate) nodeCompensateMap.set(n.id, n.compensate);
      if (Array.isArray(n.bodyNodes)) collectNodeCompensates(n.bodyNodes);
    }
  };
  let initialConstraints: readonly ConstraintSpec[] | undefined = opts.constraints;
  let compPlanEnvelope: PlanEnvelope | undefined;
  const runRow = db.query("SELECT tier FROM runs WHERE id = ?").get(runId) as { tier: string } | null;
  const runTier = runRow?.tier ?? "direct";

  if (opts.stateDir) {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].kind === "plan.state" && events[i].actor === "kernel") {
        try {
          const ps = JSON.parse(events[i].payload) as { planRef?: string };
          if (typeof ps.planRef === "string") {
            const loaded = readManifest<{
              manifest?: { nodes?: readonly RawManifestNodeLike[]; constraints?: readonly ConstraintSpec[] };
              planEnvelope?: PlanEnvelope;
            }>(opts.stateDir, ps.planRef);
            collectNodeCompensates(loaded.manifest?.nodes);
            if (!initialConstraints && Array.isArray(loaded.manifest?.constraints)) {
              initialConstraints = loaded.manifest.constraints;
            }
            if (loaded.planEnvelope) compPlanEnvelope = loaded.planEnvelope;
            break;
          }
        } catch {}
      }
    }
    for (const e of events) {
      if (e.kind === "subgraph.emitted" && e.actor === "kernel" && !isSeqRolledBack(e.seq, intervals)) {
        try {
          const ps = JSON.parse(e.payload) as { manifestRef?: string };
          if (typeof ps.manifestRef === "string") {
            const subManifest = readManifest<{ nodes?: readonly RawManifestNodeLike[] }>(opts.stateDir, ps.manifestRef);
            collectNodeCompensates(subManifest.nodes);
          }
        } catch {}
      }
    }
  }

  const postWrites: PostCheckpointWrite[] = [];
  const compensableEvents: { tool: string; nodeId: string | null; payload: unknown; seq: number }[] = [];

  for (const e of postEvents) {
    if (e.kind === "tool.result") {
      try {
        const p = JSON.parse(e.payload) as {
          ok?: boolean;
          nodeId?: string;
          tool?: string;
          reversibility?: Reversibility;
          output?: {
            abs?: string;
            existedBefore?: boolean;
            preSha256?: string | null;
            postSha256?: string;
            backupBlobRef?: string | null;
            createdDirs?: string[];
          };
        };
        if (p.ok !== true) continue;
        const toolName = typeof p.tool === "string" ? p.tool : "unknown";
        const def = registry.tools.get(toolName);
        if (def?.tier === "read" || toolName === "read_file") continue;
        const rev: Reversibility = p.reversibility ?? def?.reversibility ?? "reversible";
        if (rev === "irreversible") {
          return emitBlocked(`post-checkpoint irreversible effect (${toolName} at seq=${e.seq}) blocks rollback`);
        }
        if (rev === "compensable") {
          compensableEvents.push({
            tool: toolName,
            nodeId: typeof p.nodeId === "string" ? p.nodeId : null,
            payload: p.output ?? p,
            seq: e.seq,
          });
        }
        const hasMultiPath = p.output ? hasMultiPathOutput(p.output) : false;
        if (
            p.output &&
            typeof p.output.abs === "string" &&
            typeof p.output.postSha256 === "string" &&
            !hasMultiPath
          ) {
          let unScrubbedAbs: string | null = null;
          if (opts.stateDir && typeof (p as { targetManifestRef?: unknown }).targetManifestRef === "string") {
            try {
              unScrubbedAbs = readManifest<{ abs: string }>(
                opts.stateDir,
                (p as { targetManifestRef: string }).targetManifestRef,
              ).abs;
            } catch {}
          }
          const rawPath =
            unScrubbedAbs ??
            (typeof (p.output as { path?: unknown }).path === "string"
              ? ((p.output as { path: string }).path)
              : p.output.abs);
          const resolved = resolveInAllowedRoots(opts.projectRoot, opts.allowedRoots ?? [], rawPath);
          const realAbs =
            unScrubbedAbs ??
            (resolved.status === "ok"
              ? resolved.abs
              : resolved.status === "missing"
                ? resolved.candidateAbs
                : p.output.abs);
          const writeRootReal = findMatchedRootReal(realAbs);
          const resolvedCreatedDirs = Array.isArray(p.output.createdDirs)
            ? p.output.createdDirs
                .map((cd) => {
                  if (typeof cd !== "string") return null;
                  const rCd = resolveInAllowedRoots(writeRootReal, opts.allowedRoots ?? [], unscrubHomeDir(cd));
                  return rCd.status === "ok" ? rCd.abs : rCd.status === "missing" ? rCd.candidateAbs : null;
                })
                .filter((x): x is string => typeof x === "string")
            : [];
          postWrites.push({
            eventId: e.id,
            seq: e.seq,
            tool: toolName,
            reversibility: rev,
            abs: realAbs,
            absHash:
              typeof (p as { targetHash?: unknown }).targetHash === "string"
                ? ((p as { targetHash: string }).targetHash)
                : hashCanonicalPath(realAbs),
            existedBefore: Boolean(p.output.existedBefore),
            preSha256: p.output.preSha256 ?? null,
            postSha256: p.output.postSha256,
            backupBlobRef: p.output.backupBlobRef ?? null,
            expectAbsent: false,
            createdDirs: resolvedCreatedDirs,
            rawOutput: p.output,
          });
        } else if (p.output && hasMultiPath) {
          for (const w of multiPathWrites(p.output, {
            tool: toolName,
            reversibility: rev,
            projectRoot: opts.projectRoot,
            allowedRoots: opts.allowedRoots ?? [],
            rootRealFor: findMatchedRootReal,
          })) {
            postWrites.push({ eventId: e.id, seq: e.seq, ...w });
          }
        }
      } catch {}
    }
  }

  const rootsToLock = new Set<string>([opts.projectRoot]);
  const addMatchingAllowedRoot = (absPath: string): void => {
    const matchedAllowed = (opts.allowedRoots ?? []).find((ar) => {
      const rReal = rootRealOf(ar);
      return rReal ? containedIn(rReal, absPath) : false;
    });
    if (matchedAllowed) rootsToLock.add(matchedAllowed);
  };
  for (const w of postWrites) {
    addMatchingAllowedRoot(w.abs);
  }
  for (const entry of manifest.entries) {
    addMatchingAllowedRoot(entry.abs);
  }
  for (const comp of compensableEvents) {
    const nodeComp = comp.nodeId ? nodeCompensateMap.get(comp.nodeId) : undefined;
    if (!nodeComp?.args) continue;
    const argsRec = nodeComp.args as Record<string, unknown>;
    const pathKeys =
      nodeComp.tool && registry.tools.get(nodeComp.tool)?.paths?.length
        ? registry.tools.get(nodeComp.tool)!.paths!
        : ["path"];
    for (const key of pathKeys) {
      const rawVal = argsRec[key];
      const candidates = typeof rawVal === "string" ? [rawVal] : Array.isArray(rawVal) ? rawVal : [];
      for (const rawCompPath of candidates) {
        if (typeof rawCompPath !== "string" || !rawCompPath) continue;
        try {
          const resolved = resolveInAllowedRoots(opts.projectRoot, opts.allowedRoots ?? [], rawCompPath);
          const targetAbs =
            resolved.status === "ok"
              ? resolved.abs
              : resolved.status === "missing"
                ? resolved.candidateAbs
                : null;
          if (targetAbs) addMatchingAllowedRoot(targetAbs);
        } catch {
          // Invalid or outside-root paths are rejected by Gateway.check during compensation after lease acquisition
        }
      }
    }
  }

  let acquiredLease: AcquiredWorkspaceLease | null = null;
  if (!opts.existingLease) {
    acquiredLease = acquireWorkspaceLease(db, runId, Array.from(rootsToLock), { stateDir: opts.stateDir });
  }

  try {
    const writesByHash = new Map<string, PostCheckpointWrite[]>();
    for (const w of postWrites) {
      let arr = writesByHash.get(w.absHash);
      if (!arr) {
        arr = [];
        writesByHash.set(w.absHash, arr);
      }
      arr.push(w);
    }

    const restorePlan: {
      abs: string;
      action: "restore_bytes" | "unlink";
      blobRef?: string;
    }[] = [];
    const allCreatedDirs: string[] = [];

    for (const [absHash, chain] of writesByHash.entries()) {
      const earliest = chain[0];
      const latest = chain[chain.length - 1];
      const ckptEntry = ckptByHash.get(absHash);

      for (const item of chain) {
        for (const d of item.createdDirs) {
          if (!allCreatedDirs.includes(d)) allCreatedDirs.push(d);
        }
      }

      const restoreTarget: string | null | undefined = ckptEntry
        ? ckptEntry.existed
          ? (ckptEntry.sha256 ?? undefined)
          : null
        : manifest.scopedToPaths
          ? undefined
          : !earliest.existedBefore
            ? null
            : earliest.backupBlobRef
              ? (earliest.preSha256 ?? undefined)
              : undefined;
      const alreadyRestored =
        interruptedRollback &&
        restoreTarget !== undefined &&
        (restoreTarget === null
          ? !pathPresent(latest.abs)
          : pathPresent(latest.abs) &&
            (() => {
              const st = lstatSync(latest.abs);
              return !st.isSymbolicLink() && st.isFile() && st.nlink <= 1 && sha256Hex(readFileSync(latest.abs)) === restoreTarget;
            })());

      const alreadyCompensated = interruptedRollback && compensatedAbsHashes.has(absHash);

      if (!opts.force && !alreadyRestored && !alreadyCompensated) {
        if (!pathPresent(latest.abs)) {
          if (!latest.expectAbsent) {
            return emitBlocked(`drift detected: mutated path ${latest.abs} was externally deleted before rollback`);
          }
        } else if (latest.expectAbsent) {
          return emitBlocked(
            `drift detected: path ${latest.abs} was expected absent after move/delete but is present`,
          );
        } else {
          const lstNow = lstatSync(latest.abs);
          if (lstNow.isSymbolicLink() || !lstNow.isFile() || lstNow.nlink > 1) {
            return emitBlocked(`drift detected: mutated path ${latest.abs} is now a symlink/directory/hardlink`);
          }
          const currentSha = sha256Hex(readFileSync(latest.abs));
          if (currentSha !== latest.postSha256) {
            return emitBlocked(
              `drift detected on ${latest.abs}: disk sha256 ${currentSha.slice(0, 12)} != expected postSha256 ${latest.postSha256.slice(0, 12)}`,
            );
          }
        }
      } else if (pathPresent(latest.abs)) {
        const lstNow = lstatSync(latest.abs);
        if (lstNow.isSymbolicLink() || !lstNow.isFile() || lstNow.nlink > 1) {
          return emitBlocked(`mutated path ${latest.abs} is now a symlink/directory/hardlink even with force=true`);
        }
      }

      if (!alreadyCompensated) {
        if (ckptEntry) {
          if (!ckptEntry.existed) {
            restorePlan.push({ abs: latest.abs, action: "unlink" });
          } else {
            if (!ckptEntry.blobRef) {
              return emitBlocked(
                `checkpoint baseline for ${latest.abs} is missing blobRef${ckptEntry.excludedReason ? ` (${ckptEntry.excludedReason})` : ""}`,
              );
            }
            restorePlan.push({ abs: latest.abs, action: "restore_bytes", blobRef: ckptEntry.blobRef });
          }
        } else if (manifest.scopedToPaths) {
          if (latest.expectAbsent && earliest.backupBlobRef) {
            restorePlan.push({ abs: latest.abs, action: "restore_bytes", blobRef: earliest.backupBlobRef });
          } else {
            return emitBlocked(
              `scoped checkpoint ${checkpointId} does not cover post-checkpoint mutated path ${latest.abs}`,
            );
          }
        } else {
          if (!earliest.existedBefore) {
            restorePlan.push({ abs: latest.abs, action: "unlink" });
          } else if (earliest.backupBlobRef) {
            restorePlan.push({ abs: latest.abs, action: "restore_bytes", blobRef: earliest.backupBlobRef });
          } else {
            return emitBlocked(`mutated path ${latest.abs} lacks checkpoint entry and pre-write backupBlobRef`);
          }
        }
      }
    }

    if (!opts.force) {
      for (const entry of manifest.entries) {
        if (writesByHash.has(entry.absHash) || compensatedAbsHashes.has(entry.absHash)) continue;
        if (entry.existed) {
          if (!pathPresent(entry.abs)) {
            return emitBlocked(`drift detected: checkpointed file ${entry.abs} was externally deleted`);
          }
          const lst = lstatSync(entry.abs);
          if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink > 1) {
            return emitBlocked(`drift detected: checkpointed file ${entry.abs} is no longer a regular file`);
          }
          const nowSha = sha256Hex(readFileSync(entry.abs));
          if (nowSha !== entry.sha256) {
            return emitBlocked(`drift detected: checkpointed file ${entry.abs} was externally modified`);
          }
        } else if (pathPresent(entry.abs)) {
          return emitBlocked(`drift detected: path ${entry.abs} did not exist at checkpoint but now exists externally`);
        }
      }
    }

    const trackedAbsHashes = new Set<string>([...writesByHash.keys(), ...compensatedAbsHashes]);
    const sortedDirsDeepestFirst = [...allCreatedDirs].sort((a, b) => b.length - a.length);
    if (!opts.force) {
      for (const dir of sortedDirsDeepestFirst) {
        if (!pathPresent(dir)) continue;
        const lst = lstatSync(dir);
        if (lst.isSymbolicLink() || !lst.isDirectory()) {
          return emitBlocked(`drift detected: createdDir ${dir} became a symlink or non-directory`);
        }
        const children = readdirSync(dir);
        for (const child of children) {
          const childFull = join(dir, child);
          const childHash = hashCanonicalPath(childFull);
          const isTrackedSubdir = allCreatedDirs.some((d) => hashCanonicalPath(d) === childHash);
          const isTrackedFile = trackedAbsHashes.has(childHash);
          if (!isTrackedSubdir && !isTrackedFile) {
            return emitBlocked(`drift detected: createdDir ${dir} contains untracked entry '${child}'`);
          }
        }
      }
    }

    if (opts.force) {
      appendEvent(
        db,
        runId,
        "ask.resolved",
        { rollbackForce: true, checkpointId },
        { actor: "user" },
      );
    }

    // The first attempt's PRE_RESTORE holds the pre-rollback bytes; a fresh one would hold restored ones.
    // Reuse it only if it covers the whole plan; otherwise snapshot again, keeping its entries.
    // A path a tool result wrote after that snapshot holds newer bytes, so it is snapshotted fresh, not inherited.
    const writtenSincePrior = new Set<string>();
    if (interruptedPreRestore) {
      for (const w of postWrites) {
        if (w.seq > interruptedPreRestore.seq) writtenSincePrior.add(w.absHash);
      }
      for (const e of postEvents) {
        if (e.kind !== "tool.result" || e.seq <= interruptedPreRestore.seq) continue;
        try {
          const p = JSON.parse(e.payload) as { ok?: unknown; targetHash?: unknown; effectClass?: unknown; tool?: unknown };
          if (p.ok !== true) continue;
          const toolName = typeof p.tool === "string" ? p.tool : "";
          if (p.effectClass === "read" || registry.tools.get(toolName)?.tier === "read" || toolName === "read_file") continue;
          if (typeof p.targetHash === "string") writtenSincePrior.add(p.targetHash);
        } catch {}
      }
    }
    for (const item of restorePlan) {
      if (item.action !== "restore_bytes") continue;
      try {
        readBlob(opts.stateDir, item.blobRef!);
      } catch (e) {
        return emitBlocked(`checkpoint baseline blob missing for ${item.abs}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const priorEntries = interruptedPreRestore
      ? loadCheckpointManifest(opts.stateDir, (JSON.parse(interruptedPreRestore.payload) as { manifestRef: string }).manifestRef).entries.filter(
          (e) => !writtenSincePrior.has(e.absHash),
        )
      : [];
    const priorHashes = new Set(priorEntries.map((e) => e.absHash));
    const preRestorePaths = restorePlan.map((r) => r.abs);
    const reusedRow =
      interruptedPreRestore && preRestorePaths.every((p) => priorHashes.has(hashCanonicalPath(p)))
        ? (db.query("SELECT id FROM checkpoints WHERE run_id = ? AND event_id = ?").get(runId, interruptedPreRestore.id) as { id: number } | null)
        : null;
    const preRestore = reusedRow ? { checkpointId: reusedRow.id, seq: interruptedPreRestore!.seq } : createCheckpoint(db, runId, {
      preRestoreFor: checkpointId,
      inheritEntries: priorEntries,
      projectRoot: opts.projectRoot,
      allowedRoots: opts.allowedRoots,
      paths: preRestorePaths,
      explicitScope: true,
      stateDir: opts.stateDir,
      harnessRoot: opts.harnessRoot,
    });

    const restoredPaths: string[] = [];
    for (const item of restorePlan) {
      if (item.action === "unlink") {
        if (pathPresent(item.abs)) {
          const lst = lstatSync(item.abs);
          if (lst.isSymbolicLink() || lst.isDirectory()) {
            throw new Error(`refusing to unlink symlink or directory during rollback: ${item.abs}`);
          }
          unlinkSync(item.abs);
        }
        restoredPaths.push(item.abs);
      } else {
        let buf: Buffer;
        try {
          buf = readBlob(opts.stateDir, item.blobRef!);
        } catch (e) {
          return emitBlocked(
            `checkpoint baseline blob missing for ${item.abs}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        restoreSingleFileSafe(manifest.projectRootReal, opts.allowedRoots ?? [], item.abs, buf);
        restoredPaths.push(item.abs);
      }
    }

    for (const dir of sortedDirsDeepestFirst) {
      if (!existsSync(dir)) continue;
      const matchedRoot = findMatchedRootReal(dir);
      if (!containedIn(matchedRoot, dir) || norm(matchedRoot) === norm(dir)) continue;
      const chainCheck = verifyCanonicalExistingChain(matchedRoot, dir);
      if (!chainCheck.ok || !chainCheck.existed) continue;
      const lst = lstatSync(dir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      if (readdirSync(dir).length === 0) {
        rmdirSync(dir);
      }
    }

    for (let i = compensableEvents.length - 1; i >= 0; i--) {
      const comp = compensableEvents[i];
      if (compensatedSeqs.has(comp.seq)) continue;
      const def = registry.tools.get(comp.tool);
      const nodeComp = comp.nodeId ? nodeCompensateMap.get(comp.nodeId) : undefined;
      const customComp = comp.nodeId ? opts.nodeCompensators?.get(comp.nodeId) : undefined;
      try {
        let ranComp = false;
        let compMeta: Record<string, unknown> = {};
        if (def?.compensate) {
          await def.compensate.run(comp.payload, {
            projectRoot: opts.projectRoot,
            allowedRoots: opts.allowedRoots,
            stateDir: opts.stateDir,
            harnessRoot: opts.harnessRoot,
          });
          ranComp = true;
        }
        if (customComp && nodeComp) {
          await customComp(nodeComp, comp.payload);
          ranComp = true;
        } else if (nodeComp?.tool) {
          const compTool = registry.tools.get(nodeComp.tool);
          if (!compTool) {
            throw new Error(`node compensate tool '${nodeComp.tool}' is not registered`);
          }
          const compVerdict = check(nodeComp.tool, nodeComp.args ?? {}, {
            registry,
            mode: "build",
            projectRoot: opts.projectRoot,
            outsideRootPolicy: opts.allowedRoots
              ? { allowedRoots: opts.allowedRoots, allowReads: true }
              : undefined,
            db,
            runId,
            planEnvelope: compPlanEnvelope,
            constraints: initialConstraints,
            humanApprovalId: opts.humanApprovalId,
            stateDir: opts.stateDir,
            harnessRoot: opts.harnessRoot,
          });
          if (compVerdict.verdict === "deny") {
            throw new Error(`node compensate tool '${nodeComp.tool}' denied by gateway: ${compVerdict.reason}`);
          }
          if (
            runTier === "auto" &&
            (compVerdict.effectiveEffectClass === "self_config" ||
              compVerdict.effectiveEffectClass === "persistent_effect")
          ) {
            throw new Error(
              `auto tier forbids '${compVerdict.effectiveEffectClass}' in compensate tool '${nodeComp.tool}'`,
            );
          }
          if (compVerdict.verdict === "ask" && !opts.humanApprovalId) {
            throw new Error(
              `node compensate tool '${nodeComp.tool}' requires explicit humanApprovalId (${compVerdict.reason})`,
            );
          }
          await compTool.run(nodeComp.args ?? {}, {
            projectRoot: opts.projectRoot,
            abs: compVerdict.abs,
            allowedRoots: opts.allowedRoots,
            stateDir: opts.stateDir,
            harnessRoot: opts.harnessRoot,
          });
          compMeta = {
            compensationTool: nodeComp.tool,
            effectClass: compVerdict.effectiveEffectClass ?? compTool.effectClass ?? "file_write",
            absHash: compVerdict.abs ? hashCanonicalPath(compVerdict.abs) : null,
            targetManifestRef:
              compVerdict.abs && opts.stateDir ? writeManifest(opts.stateDir, { abs: compVerdict.abs }) : null,
            humanApprovalId: opts.humanApprovalId ?? null,
          };
          ranComp = true;
        }
        if (!ranComp) {
          throw new Error(
            `no executable compensator registered for compensable ${comp.tool}${comp.nodeId ? ` (node=${comp.nodeId})` : ""}`,
          );
        }
        appendEvent(
          db,
          runId,
          "compensation.succeeded",
          { tool: comp.tool, nodeId: comp.nodeId, targetSeq: comp.seq, ...compMeta },
          { actor: "kernel" },
        );
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e);
        appendEvent(
          db,
          runId,
          "compensation.failed",
          { tool: comp.tool, nodeId: comp.nodeId, targetSeq: comp.seq, error: errMsg },
          { actor: "kernel" },
        );
        appendEvent(
          db,
          runId,
          "unconfirmed_effect",
          { tool: comp.tool, nodeId: comp.nodeId, targetSeq: comp.seq, reason: "compensation_failed", error: errMsg },
          { actor: "kernel" },
        );
        return emitBlocked(`compensation failed for ${comp.tool} (seq=${comp.seq}): ${errMsg}`);
      }
    }

    // rollback.completed marks everything up to its own seq as rolled back. A tool result logged after the
    // plan was read was never restored, so completing would hide a live write; leave the attempt unclaimed instead.
    const late: { seq: number | null; kind: string | null } = { seq: null, kind: null };
    withEventTransaction(db, () => {
      const row = db
        .query("SELECT seq, kind FROM events WHERE run_id = ? AND seq > ? AND kind IN ('tool.result', 'unconfirmed_effect') ORDER BY seq ASC LIMIT 1")
        .get(runId, plannedThroughSeq) as { seq: number; kind: string } | null;
      if (row) {
        late.seq = row.seq;
        late.kind = row.kind;
        return;
      }
      appendEvent(
        db,
        runId,
        "checkpoint.restored",
        { checkpointId, label: ckptRow.label, restoredCount: restoredPaths.length },
        { actor: "kernel" },
      );
      appendEvent(
        db,
        runId,
        "rollback.completed",
        {
          checkpointId,
          rolledBackAfterSeq: ckptEvent.seq,
          preRestoreCheckpointId: preRestore.checkpointId,
          preRestoreEventSeq: preRestore.seq,
          restoredPathHashes: restoredPaths.map((p) => hashCanonicalPath(p)),
        },
        { actor: "kernel" },
      );
    });
    if (late.seq !== null) {
      const what = late.kind === "unconfirmed_effect" ? "an unconfirmed_effect" : "a tool result";
      return emitBlocked(`${what} (seq=${late.seq}) was logged while rollback ran; re-run rollback`);
    }

    return {
      ok: true,
      rolledBackAfterSeq: ckptEvent.seq,
      restoredPaths,
    };
  } finally {
    if (acquiredLease) {
      releaseWorkspaceLease(db, runId, acquiredLease);
    }
  }
}
