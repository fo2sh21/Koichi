import { existsSync, lstatSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { unscrubHomeDir } from "../../core/checkpoint-multipath.ts";
import { readRun } from "../../core/event-log.ts";
import { readBlob, sha256Hex, writeTmpThenRename } from "../../core/state-dir.ts";
import { hookChangedProblemReason, parseHookChangedEvent, resolveHookChangedAbs } from "../../core/store/hook-changes.ts";
import { loadCheckpointManifest } from "../../core/store/manifest-v2.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { hashCanonicalPath, rootRealOf, verifyRestorePathChain } from "../../tools/paths.ts";
import { getTool, type ToolRegistry } from "../../tools/registry.ts";

export function laterRunRestoreBlocked(abs: string, reason: string): Error {
  return Object.assign(new Error(`later turn restore blocked for ${abs}: ${reason}`), { blocked: true });
}

export function restoreLaterRunWrites(opts: {
  db: Database;
  runId: string;
  manifestRef: string;
  stateDir: string | undefined;
  registry: ToolRegistry;
  untilSeq?: number;
  allowedRoots?: readonly string[];
}): string[] {
  const registry = opts.registry;
  const first = new Map<string, { existedBefore: boolean; backupBlobRef: string | null }>();
  const latestPost = new Map<string, string | null>();
  const fromPaths = new Set<string>();
  let manifest: ReturnType<typeof loadCheckpointManifest> | null = null;
  for (const e of readRun(opts.db, opts.runId)) {
    if (opts.untilSeq !== undefined && e.seq >= opts.untilSeq) continue;
    if (e.kind === "hook.changed") {
      if (e.actor !== "kernel") continue;
      const parsed = parseHookChangedEvent(e, { stateDir: opts.stateDir });
      if (!parsed) continue;
      manifest ??= loadCheckpointManifest(opts.stateDir, opts.manifestRef);
      if (parsed.truncated || parsed.incomplete) {
        throw laterRunRestoreBlocked(
          manifest.projectRootReal,
          `hook.changed (event ${parsed.eventId}) ${hookChangedProblemReason(parsed)}; file state is unknown`,
        );
      }
      for (const file of parsed.files) {
        const abs = resolveHookChangedAbs(manifest.projectRootReal, file);
        if (!abs) {
          throw laterRunRestoreBlocked(file.path, `hook.changed (event ${parsed.eventId}) contained unsafe path`);
        }
        if (!first.has(abs)) {
          first.set(abs, { existedBefore: file.created !== true, backupBlobRef: null });
        }
        latestPost.set(hashCanonicalPath(abs), file.postSha256);
      }
      continue;
    }
    if (e.kind !== "tool.result") continue;
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(e.payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (p.ok !== true) continue;
    const toolName = typeof p.tool === "string" ? p.tool : "unknown";
    if (toolName === "read_file" || getTool(registry, toolName)?.tier === "read") continue;
    const out = p.output as Record<string, unknown> | undefined;
    if (!out) continue;
    if (typeof out.abs === "string" && typeof out.postSha256 === "string") {
      const abs = unscrubHomeDir(out.abs);
      if (abs !== "" && !first.has(abs)) {
        first.set(abs, {
          existedBefore: out.existedBefore === true,
          backupBlobRef: typeof out.backupBlobRef === "string" ? (out.backupBlobRef as string) : null,
        });
      }
      if (abs !== "") latestPost.set(hashCanonicalPath(abs), out.postSha256 as string);
    }
    if (typeof out.fromAbs === "string") {
      const from = unscrubHomeDir(out.fromAbs);
      if (from !== "") fromPaths.add(from);
    }
  }
  if (first.size === 0 && fromPaths.size === 0) return [];
  manifest ??= loadCheckpointManifest(opts.stateDir, opts.manifestRef);
  const byHash = new Map(manifest.entries.map((entry) => [entry.absHash, entry]));
  const allRootReals = [
    manifest.projectRootReal,
    ...(opts.allowedRoots ?? []).map((r) => rootRealOf(r)).filter((x): x is string => Boolean(x)),
  ];
  const checkPathChain = (abs: string): void => {
    const chain = verifyRestorePathChain(allRootReals, abs);
    if (!chain.ok) throw laterRunRestoreBlocked(abs, chain.reason);
  };
  for (const abs of first.keys()) checkPathChain(abs);
  for (const abs of fromPaths) {
    if (first.has(abs)) continue;
    const entry = byHash.get(hashCanonicalPath(abs));
    if (entry?.existed && entry.blobRef && !existsSync(abs)) checkPathChain(abs);
  }
  const restored: string[] = [];
  const diskSha = (abs: string): string | null => {
    try {
      const st = lstatSync(abs);
      if (!st.isFile() || st.isSymbolicLink()) return null;
      return sha256Hex(readFileSync(abs));
    } catch {
      return null;
    }
  };
  const ops: Array<{ kind: "unlink"; abs: string } | { kind: "write"; abs: string; blobRef: string }> = [];
  for (const [abs, seed] of first) {
    const absHash = hashCanonicalPath(abs);
    const expectedPost = latestPost.get(absHash);
    const entry = byHash.get(absHash);
    const wantUnlink = entry ? !entry.existed : !seed.existedBefore;
    if (wantUnlink) {
      if (existsSync(abs)) {
        const now = diskSha(abs);
        if (now === null) throw laterRunRestoreBlocked(abs, "path is not a regular file");
        if (expectedPost === null || now !== expectedPost) {
          throw laterRunRestoreBlocked(abs, "externally modified after the turn wrote it");
        }
        ops.push({ kind: "unlink", abs });
      }
      restored.push(abs);
      continue;
    }
    if (expectedPost === null) {
      if (existsSync(abs)) throw laterRunRestoreBlocked(abs, "externally modified after the turn wrote it");
    } else {
      const now = diskSha(abs);
      if (now === null) throw laterRunRestoreBlocked(abs, "externally deleted before restore");
      if (now !== expectedPost) throw laterRunRestoreBlocked(abs, "externally modified after the turn wrote it");
    }
    let blobRef: string | null = null;
    if (entry?.existed && entry.blobRef) blobRef = entry.blobRef;
    else if (seed.backupBlobRef) blobRef = seed.backupBlobRef;
    if (blobRef === null) throw laterRunRestoreBlocked(abs, "no checkpoint baseline or pre-write backup");
    readBlob(opts.stateDir, blobRef);
    ops.push({ kind: "write", abs, blobRef });
    restored.push(abs);
  }
  for (const abs of fromPaths) {
    if (first.has(abs)) continue;
    const entry = byHash.get(hashCanonicalPath(abs));
    if (entry?.existed && entry.blobRef && !existsSync(abs)) {
      readBlob(opts.stateDir, entry.blobRef);
      ops.push({ kind: "write", abs, blobRef: entry.blobRef });
      restored.push(abs);
    }
  }
  for (const op of ops) {
    checkPathChain(op.abs);
    if (op.kind === "unlink") unlinkSync(op.abs);
    else writeTmpThenRename(join(dirname(op.abs), `.rewind-${randomBytes(6).toString("hex")}.tmp`), op.abs, readBlob(opts.stateDir, op.blobRef), 0o644);
  }
  return restored;
}
