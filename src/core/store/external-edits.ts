import type { ToolRegistry } from "../../tools/registry.ts";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import type { SqlDb as Database } from "../sqlite.ts";
import { appendEvent, withEventTransaction } from "../event-log.ts";
import { sha256Hex, writeManifest } from "../state-dir.ts";
import { rootRealOf, hashCanonicalPath } from "../../tools/contracts.ts";
import type { CreatedCheckpoint } from "../checkpoints.ts";
import type { SnapshotResult } from "./snapshot.ts";
import { buildTreeCheckpoint } from "./checkpoint-v2.ts";
import { diffTrees } from "./diff.ts";
import { collectLoggedWrites } from "./logged-writes.ts";

export interface ExternalEditCheck {
  baseTree: string | null;
  baseEventId: number | null;
  paths: string[];
}

export function unreadableChanges(stateDir: string, now: SnapshotResult, targetTree: string): string[] {
  if (now.unreadablePaths.length === 0) return [];
  const changed = diffTrees(stateDir, targetTree, now.treeRef).map((c) => c.rel);
  return now.unreadablePaths.filter((u) => changed.some((r) => r === u || r.startsWith(`${u}/`)));
}

function placeholders(n: number): string {
  return n === 0 ? "" : n === 1 ? "?" : new Array<string>(n).fill("?").join(",");
}

export function findExternalEdits(
  db: Database,
  opts: { runIds: readonly string[]; projectRoot: string; stateDir: string; nowTree: string; registry: ToolRegistry },
): ExternalEditCheck {
  if (opts.runIds.length === 0) return { baseTree: null, baseEventId: null, paths: [] };
  const marks = placeholders(opts.runIds.length);
  const rows = db
    .query(
      `SELECT id, run_id, kind, payload FROM events WHERE run_id IN (${marks}) AND kind IN ('checkpoint.created', 'rollback.completed') ORDER BY id DESC`,
    )
    .all(...opts.runIds) as { id: number; run_id: string; kind: string; payload: string }[];
  let baseTree: string | null = null;
  let baseEventId: number | null = null;
  for (const r of rows) {
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(r.payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (r.kind === "rollback.completed") {
      if (typeof p.targetTreeRef === "string" && p.targetTreeRef.length > 0) {
        baseTree = p.targetTreeRef;
        baseEventId = r.id;
        break;
      }
      continue;
    }
    if (typeof p.treeRef !== "string" || p.treeRef.length === 0) continue;
    if (Array.isArray(p.externalEditPaths)) continue;
    try {
      const row = db
        .query("SELECT expired_at FROM checkpoints WHERE run_id = ? AND event_id = ?")
        .get(r.run_id, r.id) as { expired_at: string | null } | null;
      if (row && (row.expired_at === null || row.expired_at === undefined)) {
        baseTree = p.treeRef;
        baseEventId = r.id;
        break;
      }
    } catch {
      continue;
    }
  }
  if (baseTree === null || baseEventId === null) return { baseTree: null, baseEventId: null, paths: [] };
  const changes = diffTrees(opts.stateDir, baseTree, opts.nowTree);
  if (changes.length === 0) return { baseTree, baseEventId, paths: [] };
  const { writes, unknown, unknownAll, unknownHook } = collectLoggedWrites(db, opts.runIds, baseEventId, {
    projectRoot: opts.projectRoot,
    stateDir: opts.stateDir,
    registry: opts.registry,
  });
  const rootReal = rootRealOf(opts.projectRoot) ?? opts.projectRoot;
  const out: string[] = [];
  for (const c of changes) {
    const abs = join(rootReal, ...c.rel.split("/"));
    let disk: Buffer | null = null;
    try {
      disk = readFileSync(abs);
    } catch {
      disk = null;
    }
    const logged = writes.get(hashCanonicalPath(abs));
    if (logged !== undefined) {
      if (logged.postSha256 === null && disk === null) continue;
      if (logged.postSha256 !== null && disk !== null && sha256Hex(disk) === logged.postSha256) continue;
      out.push(c.rel);
      continue;
    }
    if (unknownHook?.has(abs)) {
      out.push(c.rel);
      continue;
    }
    if (unknown.has(abs)) continue;
    if (unknownAll) {
      out.push(c.rel);
      continue;
    }
    if (c.after === null && disk !== null) continue;
    out.push(c.rel);
  }
  out.sort();
  return { baseTree, baseEventId, paths: out };
}

export function recordExternalEditCheckpoint(
  db: Database,
  runId: string,
  opts: { rootReal: string; stateDir?: string; harnessRoot?: string; snapshot: SnapshotResult; paths: string[] },
): CreatedCheckpoint {
  const draft = buildTreeCheckpoint({
    runId,
    label: "EXTERNAL_USER_EDIT",
    rootReal: opts.rootReal,
    stateDir: opts.stateDir,
    harnessRoot: opts.harnessRoot,
    snapshot: opts.snapshot,
  });
  const manifestRef = writeManifest(opts.stateDir, draft.manifest);
  const externalEditPaths = opts.paths.slice(0, 200);
  const { ev, row } = withEventTransaction(db, () => {
    const ev = appendEvent(
      db,
      runId,
      "checkpoint.created",
      {
        label: "EXTERNAL_USER_EDIT",
        manifestRef,
        worldFingerprint: draft.worldFingerprint,
        fileCount: draft.fileCount,
        scopedToPaths: false,
        reversible: true,
        treeRef: draft.treeRef,
        externalEditPaths,
      },
      { actor: "kernel" },
    );
    db.query(
      "INSERT INTO checkpoints (run_id, label, event_id, reversible, trigger, tree_ref, skipped) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(runId, "EXTERNAL_USER_EDIT", ev.id, 1, "EXTERNAL_USER_EDIT", draft.treeRef, JSON.stringify(draft.skipped));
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
    worldFingerprint: draft.worldFingerprint,
    fileCount: draft.fileCount,
  };
}
