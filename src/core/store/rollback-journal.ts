import { lstatSync, readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { containedIn } from "../../tools/contracts.ts";
import { readBlob, sha256Hex } from "../state-dir.ts";
import { newJournalId, type RestoreJournal } from "./restore-journal.ts";
import type { RestoreOp } from "./restore-plan.ts";

export interface RollbackPlanItem {
  abs: string;
  action: "restore_bytes" | "unlink";
  blobRef?: string;
}

export interface RollbackJournalMeta {
  kind: "rollback";
  runId: string;
  checkpointId: number;
  label: string;
  rolledBackAfterSeq: number;
  preRestoreCheckpointId: number;
  preRestoreEventSeq: number;
  plannedThroughSeq: number;
  restoredPathHashes: string[];
  restoredPosts?: (string | null)[];
  compensations: { runId: string; seq: number }[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

export function parseRollbackMeta(meta: unknown): RollbackJournalMeta | null {
  if (!isRecord(meta)) return null;
  if (meta.kind !== "rollback") return null;
  if (typeof meta.runId !== "string" || meta.runId.length === 0) return null;
  if (typeof meta.checkpointId !== "number" || !Number.isInteger(meta.checkpointId)) return null;
  if (typeof meta.label !== "string") return null;
  if (typeof meta.rolledBackAfterSeq !== "number") return null;
  if (typeof meta.preRestoreCheckpointId !== "number" || !Number.isInteger(meta.preRestoreCheckpointId)) return null;
  if (typeof meta.preRestoreEventSeq !== "number" || !Number.isInteger(meta.preRestoreEventSeq)) return null;
  if (typeof meta.plannedThroughSeq !== "number") return null;
  if (!Array.isArray(meta.restoredPathHashes) || !meta.restoredPathHashes.every((h) => typeof h === "string")) return null;
  if (!Array.isArray(meta.compensations)) return null;
  const compensations: { runId: string; seq: number }[] = [];
  for (const c of meta.compensations) {
    if (!isRecord(c) || typeof c.runId !== "string" || typeof c.seq !== "number" || !Number.isInteger(c.seq)) return null;
    compensations.push({ runId: c.runId, seq: c.seq });
  }
  const posts = meta.restoredPosts;
  const restoredPosts =
    Array.isArray(posts) && posts.length === meta.restoredPathHashes.length && posts.every((p) => p === null || typeof p === "string")
      ? (posts as (string | null)[])
      : undefined;
  return {
    kind: "rollback",
    runId: meta.runId,
    checkpointId: meta.checkpointId,
    label: meta.label,
    rolledBackAfterSeq: meta.rolledBackAfterSeq,
    preRestoreCheckpointId: meta.preRestoreCheckpointId,
    preRestoreEventSeq: meta.preRestoreEventSeq,
    plannedThroughSeq: meta.plannedThroughSeq,
    restoredPathHashes: meta.restoredPathHashes as string[],
    ...(restoredPosts ? { restoredPosts } : {}),
    compensations,
  };
}

function diskSha(abs: string): string | null {
  let lst;
  try {
    lst = lstatSync(abs);
  } catch {
    return null;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return null;
  return sha256Hex(readFileSync(abs));
}

function relOf(rootReal: string, abs: string): string | null {
  const rel = relative(rootReal, abs).split(sep).join("/");
  if (rel.length === 0) return null;
  for (const s of rel.split("/")) {
    if (s === "" || s === "." || s === "..") return null;
  }
  if (rel.includes("\\")) return null;
  return rel;
}

function depthOf(rel: string): number {
  return rel.split("/").length;
}

function comparePath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildRollbackJournalOps(
  stateDir: string | undefined,
  projectRootReal: string,
  plan: readonly RollbackPlanItem[],
): { eligible: boolean; ops: RestoreOp[] } {
  const blobs = new Map<string, boolean>();
  for (const item of plan) {
    if (!containedIn(projectRootReal, item.abs)) return { eligible: false, ops: [] };
    if (item.action === "restore_bytes") {
      if (typeof item.blobRef !== "string" || !/^[0-9a-f]{64}$/.test(item.blobRef)) {
        return { eligible: false, ops: [] };
      }
      let ok = blobs.get(item.blobRef);
      if (ok === undefined) {
        try {
          ok = sha256Hex(readBlob(stateDir, item.blobRef)) === item.blobRef;
        } catch {
          ok = false;
        }
        blobs.set(item.blobRef, ok);
      }
      if (!ok) return { eligible: false, ops: [] };
    }
  }
  const deletes: { kind: "delete"; path: string; before: string }[] = [];
  const writes: { kind: "write"; path: string; before: string | null; after: string }[] = [];
  for (const item of plan) {
    const rel = relOf(projectRootReal, item.abs);
    if (rel === null) return { eligible: false, ops: [] };
    if (item.action === "unlink") {
      const before = diskSha(item.abs);
      if (before === null) continue;
      deletes.push({ kind: "delete", path: rel, before });
    } else {
      const before = diskSha(item.abs);
      const after = item.blobRef as string;
      if (before === after) continue;
      writes.push({ kind: "write", path: rel, before, after });
    }
  }
  deletes.sort((a, b) => depthOf(b.path) - depthOf(a.path) || comparePath(a.path, b.path));
  writes.sort((a, b) => depthOf(a.path) - depthOf(b.path) || comparePath(a.path, b.path));
  return { eligible: true, ops: [...deletes, ...writes] };
}

export function newRollbackJournal(args: {
  runId: string;
  rootReal: string;
  caseInsensitive: boolean;
  ops: RestoreOp[];
  meta: RollbackJournalMeta;
}): RestoreJournal {
  return {
    v: 1,
    id: newJournalId(),
    runId: args.runId,
    rootReal: args.rootReal,
    caseInsensitive: args.caseInsensitive,
    preRestoreTree: null,
    targetTree: null,
    ops: args.ops,
    state: "prepared",
    createdAtMs: Date.now(),
    meta: { ...args.meta },
  };
}
