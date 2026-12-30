import { join } from "node:path";
import type { SqlDb as Database } from "../sqlite.ts";
import { readManifest } from "../state-dir.ts";
import { getRollbackIntervals, isSeqRolledBack } from "../event-log.ts";
import { hashCanonicalPath, resolveInAllowedRoots, rootRealOf, type Reversibility } from "../../tools/contracts.ts";
import { hasMultiPathOutput, multiPathWrites, unscrubHomeDir } from "../checkpoint-multipath.ts";
import type { ToolRegistry } from "../../tools/registry.ts";
import { restoreTool } from "../../tools/restore-tool.ts";
import { listTreeFiles } from "./diff.ts";
import { parseHookChangedEvent, resolveHookChangedAbs } from "./hook-changes.ts";
export interface LoggedWrite {
  abs: string;
  postSha256: string | null;
}

function placeholders(n: number): string {
  return n === 0 ? "" : n === 1 ? "?" : new Array<string>(n).fill("?").join(",");
}

interface ScannedEvent {
  id: number;
  run_id: string;
  seq: number;
  actor: string;
  kind: string;
  payload: string;
}

export function collectLoggedWrites(
  db: Database,
  runIds: readonly string[],
  afterEventId: number,
  opts: { projectRoot: string; stateDir?: string; registry: ToolRegistry },
): { writes: Map<string, LoggedWrite>; unknown: Set<string>; unknownAll?: boolean; unknownHook?: Set<string> } {
  const writes = new Map<string, LoggedWrite>();
  const unknown = new Set<string>();
  const unknownHook = new Set<string>();
  let unknownAll = false;
  if (runIds.length === 0) return { writes, unknown };
  const rootReal = rootRealOf(opts.projectRoot) ?? opts.projectRoot;
  const registry = opts.registry;
  const marks = placeholders(runIds.length);
  const rows = db
    .query(
      `SELECT id, run_id, seq, actor, kind, payload FROM events WHERE run_id IN (${marks}) AND id > ? AND kind IN ('tool.result', 'rollback.completed', 'checkpoint.created', 'hook.changed') ORDER BY id ASC`,
    )
    .all(...runIds, afterEventId) as ScannedEvent[];
  const byRun = new Map<string, ScannedEvent[]>();
  for (const r of rows) {
    const list = byRun.get(r.run_id);
    if (list) list.push(r);
    else byRun.set(r.run_id, [r]);
  }
  const intervals = new Map<string, ReturnType<typeof getRollbackIntervals>>();
  for (const [runId, list] of byRun) {
    intervals.set(
      runId,
      getRollbackIntervals(
        list.map((e) => ({ seq: e.seq, kind: e.kind, actor: e.actor, payload: e.payload }) as never),
      ),
    );
  }
  const treeHashToAbs = new Map<string, string>();
  const indexTree = (treeRef: string): void => {
    try {
      for (const f of listTreeFiles(opts.stateDir, treeRef)) {
        treeHashToAbs.set(hashCanonicalPath(join(rootReal, ...f.rel.split("/"))), join(rootReal, ...f.rel.split("/")));
      }
    } catch {}
  };
  for (const r of rows) {
    if (r.kind !== "checkpoint.created") continue;
    try {
      const p = JSON.parse(r.payload) as { treeRef?: unknown };
      if (typeof p.treeRef === "string" && p.treeRef.length > 0) indexTree(p.treeRef);
    } catch {}
  }
  for (const r of rows) {
    if (r.kind === "tool.result") {
      const iv = intervals.get(r.run_id) ?? [];
      if (isSeqRolledBack(r.seq, iv)) continue;
      let p: {
        ok?: unknown;
        tool?: unknown;
        effectClass?: unknown;
        reversibility?: unknown;
        targetHash?: unknown;
        targetManifestRef?: unknown;
        output?: { abs?: unknown; path?: unknown; postSha256?: unknown; createdDirs?: unknown } & Record<string, unknown>;
      };
      try {
        p = JSON.parse(r.payload) as typeof p;
      } catch {
        continue;
      }
      if (p.ok !== true) continue;
      const toolName = typeof p.tool === "string" ? p.tool : "unknown";
      if (toolName === "read_file") continue;
      let def: ReturnType<typeof restoreTool>;
      try {
        def = restoreTool(registry, toolName);
      } catch {
        def = undefined;
      }
      if (def?.tier === "read") continue;
      if (def !== undefined && p.effectClass === "read") continue;
      const output = p.output;
      if (typeof output !== "object" || output === null) continue;
      const rev = (typeof p.reversibility === "string" ? p.reversibility : undefined) as Reversibility | undefined;
      if (hasMultiPathOutput(output)) {
        try {
          for (const w of multiPathWrites(output, {
            tool: toolName,
            reversibility: rev ?? "reversible",
            projectRoot: opts.projectRoot,
            allowedRoots: [],
            rootRealFor: () => rootReal,
          })) {
            writes.set(w.absHash, { abs: w.abs, postSha256: w.expectAbsent ? null : w.postSha256 });
          }
        } catch {}
        continue;
      }
      if (typeof output.abs !== "string" || typeof output.postSha256 !== "string") continue;
      let unscrubbed: string | null = null;
      if (opts.stateDir && typeof p.targetManifestRef === "string") {
        try {
          unscrubbed = readManifest<{ abs: string }>(opts.stateDir, p.targetManifestRef).abs;
        } catch {}
      }
      const rawPath =
        unscrubbed ??
        (typeof output.path === "string" ? (output.path as string) : output.abs);
      const resolved = resolveInAllowedRoots(opts.projectRoot, [], unscrubHomeDir(rawPath));
      const realAbs =
        unscrubbed ??
        (resolved.status === "ok" ? resolved.abs : resolved.status === "missing" ? resolved.candidateAbs : output.abs);
      const key =
        typeof p.targetHash === "string" ? (p.targetHash as string) : hashCanonicalPath(realAbs);
      writes.set(key, { abs: realAbs, postSha256: output.postSha256 });
    } else if (r.kind === "hook.changed") {
      if (r.actor !== "kernel") continue;
      const iv = intervals.get(r.run_id) ?? [];
      if (isSeqRolledBack(r.seq, iv)) continue;
      const parsed = parseHookChangedEvent(r, { stateDir: opts.stateDir });
      if (!parsed) continue;
      const hasUnknownFile = parsed.files.some((f) => f.unknown === true);
      const wholeUnknown =
        parsed.truncated ||
        (parsed.incomplete === true &&
          (parsed.incompleteReason === "post_snapshot_failed" ||
            parsed.incompleteReason === "skipped_list_capped" ||
            parsed.incompleteReason === undefined ||
            (parsed.incompleteReason === "unstored_file" && !hasUnknownFile)));
      if (wholeUnknown) {
        unknownAll = true;
        continue;
      }
      for (const file of parsed.files) {
        const abs = resolveHookChangedAbs(rootReal, file);
        if (!abs) continue;
        if (file.unknown === true) {
          unknownHook.add(abs);
          continue;
        }
        unknown.delete(abs);
        unknownHook.delete(abs);
        writes.set(file.absHash, { abs, postSha256: file.postSha256 });
      }
    } else if (r.kind === "rollback.completed") {
      let q: { targetTreeRef?: unknown; restoredPathHashes?: unknown; restoredPosts?: unknown };
      try {
        q = JSON.parse(r.payload) as typeof q;
      } catch {
        continue;
      }
      if (typeof q.targetTreeRef === "string" && q.targetTreeRef.length > 0) continue;
      if (!Array.isArray(q.restoredPathHashes)) continue;
      const posts = Array.isArray(q.restoredPosts) && q.restoredPosts.length === q.restoredPathHashes.length ? q.restoredPosts : null;
      for (const [i, h] of q.restoredPathHashes.entries()) {
        if (typeof h !== "string") continue;
        const post = posts?.[i];
        if (post === null || typeof post === "string") {
          const abs = writes.get(h)?.abs ?? treeHashToAbs.get(h);
          if (abs !== undefined) unknown.delete(abs);
          writes.set(h, { abs: abs ?? "", postSha256: post });
          continue;
        }
        const hit = writes.get(h);
        if (hit) unknown.add(hit.abs);
        else {
          const treeHit = treeHashToAbs.get(h);
          if (treeHit) unknown.add(treeHit);
        }
      }
    }
  }
  return {
    writes,
    unknown,
    ...(unknownAll ? { unknownAll } : {}),
    ...(unknownHook.size > 0 ? { unknownHook } : {}),
  };
}
