import type { SqlDb as Database } from "../core/sqlite.ts";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import { getRollbackIntervals, isSeqRolledBack, type LogEvent } from "../core/event-log.ts";
import { MAX_BLOB_BYTES, readManifest, sha256Hex } from "../core/state-dir.ts";
import {
  hashCanonicalPath,
  isCriticalDeniedPath,
  isSecretPath,
  resolveInAllowedRoots,
  sanitizePathInput,
  type EffectClass,
} from "../tools/contracts.ts";
import { readMovedFiles, unscrubHomeDir } from "../core/checkpoint-multipath.ts";
import { hookChangedProblemReason, hookChangedWholeUnknown, parseHookChangedEvent } from "../core/store/hook-changes.ts";
import { readFileTool } from "../tools/read_file.ts";
import type { RunVerifierOptions } from "./verifier.ts";

export interface EffectRecord {
  eventId: number;
  seq: number;
  nodeId: string | null;
  tool: string;
  effectClass: EffectClass;
  abs: string | null;
  targetHash: string | null;
  postSha256: string | null;
  hookChangedUnknown?: boolean;
  hookChangedEventId?: number;
  hookChangedReason?: string;
  humanApprovalId: string | null;
  policyAllowed: boolean;
}

export function collectActiveEffectRecords(db: Database, runId: string, stateDir?: string): EffectRecord[] {
  const rollbackRows = db
    .query("SELECT seq, actor, kind, payload FROM events WHERE run_id = ? AND kind = 'rollback.completed' ORDER BY seq ASC")
    .all(runId) as LogEvent[];
  const intervals = getRollbackIntervals(rollbackRows);
  const rows = db
    .query("SELECT id, seq, actor, kind, payload FROM events WHERE run_id = ? AND kind IN ('tool.result', 'hook.changed') ORDER BY seq ASC")
    .all(runId) as LogEvent[];
  const hookRows: LogEvent[] = [];

  const out: EffectRecord[] = [];
  for (const e of rows) {
    if (e.kind === "hook.changed") {
      hookRows.push(e);
      continue;
    }
    if (!isSeqRolledBack(e.seq, intervals)) {
      try {
        const p = JSON.parse(e.payload) as {
          ok?: boolean;
          nodeId?: string;
          tool?: string;
          effectClass?: EffectClass;
          targetHash?: string | null;
          targetManifestRef?: string | null;
          humanApprovalId?: string | null;
          policyAllowed?: boolean;
          output?: {
            path?: string;
            abs?: string;
            postSha256?: string;
          };
        };
        if (p.ok !== true) continue;
        const toolName = typeof p.tool === "string" ? p.tool : "unknown";
        const effectClass: EffectClass =
          p.effectClass ?? (toolName === "read_file" ? "read" : "file_write");
        if (effectClass === "read") continue;
        let unScrubbedAbs: string | null = null;
        if (stateDir && typeof p.targetManifestRef === "string") {
          try {
            unScrubbedAbs = readManifest<{ abs: string }>(stateDir, p.targetManifestRef).abs;
          } catch {}
        }
        const rawPath =
          unScrubbedAbs ??
          (typeof p.output?.path === "string" && !p.output.path.startsWith("~")
            ? p.output.path
            : typeof p.output?.abs === "string"
              ? p.output.abs
              : null);
        out.push({
          eventId: e.id,
          seq: e.seq,
          nodeId: typeof p.nodeId === "string" ? p.nodeId : null,
          tool: toolName,
          effectClass,
          abs: rawPath,
          targetHash: typeof p.targetHash === "string" ? p.targetHash : rawPath ? hashCanonicalPath(rawPath) : null,
          postSha256: typeof p.output?.postSha256 === "string" ? p.output.postSha256 : null,
          humanApprovalId: typeof p.humanApprovalId === "string" ? p.humanApprovalId : null,
          policyAllowed: p.policyAllowed === true,
        });
        const moved = p.output && typeof p.output === "object" ? readMovedFiles(p.output) : null;
        if (moved) {
          for (const m of moved) {
            const toAbs = unscrubHomeDir(m.toAbs);
            out.push({
              eventId: e.id,
              seq: e.seq,
              nodeId: typeof p.nodeId === "string" ? p.nodeId : null,
              tool: toolName,
              effectClass,
              abs: toAbs,
              targetHash: hashCanonicalPath(toAbs),
              postSha256: m.sha256,
              humanApprovalId: typeof p.humanApprovalId === "string" ? p.humanApprovalId : null,
              policyAllowed: p.policyAllowed === true,
            });
          }
        }
      } catch {}
    }
  }
  if (hookRows.length > 0 && out.length > 0) {
    const hookByTarget = new Map<
      string,
      { seq: number; eventId: number; postSha256: string | null; unknown: boolean; reason: string }[]
    >();
    const wholeUnknownEvents: { seq: number; eventId: number; reason: string }[] = [];
    for (const row of hookRows) {
      if (isSeqRolledBack(row.seq, intervals)) continue;
      const parsed = parseHookChangedEvent(row, { stateDir });
      if (!parsed) continue;
      const reason = hookChangedProblemReason(parsed);
      if (hookChangedWholeUnknown(parsed)) {
        wholeUnknownEvents.push({ seq: parsed.seq, eventId: parsed.eventId, reason });
      }
      for (const file of parsed.files) {
        let list = hookByTarget.get(file.absHash);
        if (!list) {
          list = [];
          hookByTarget.set(file.absHash, list);
        }
        list.push({
          seq: parsed.seq,
          eventId: parsed.eventId,
          postSha256: file.postSha256,
          unknown: file.unknown === true,
          reason,
        });
      }
    }
    for (const eff of out) {
      if (eff.effectClass !== "file_write" && eff.tool !== "write_file") continue;
      let latestWholeUnknown: { seq: number; eventId: number; reason: string } | undefined;
      for (const t of wholeUnknownEvents) {
        if (t.seq > eff.seq) latestWholeUnknown = t;
      }
      const list = eff.targetHash ? hookByTarget.get(eff.targetHash) : undefined;
      let latestFile: { seq: number; eventId: number; postSha256: string | null; unknown: boolean; reason: string } | undefined;
      if (list) {
        for (const item of list) {
          if (item.seq > eff.seq) latestFile = item;
        }
      }
      if (latestWholeUnknown && (!latestFile || latestWholeUnknown.seq >= latestFile.seq)) {
        eff.hookChangedUnknown = true;
        eff.hookChangedEventId = latestWholeUnknown.eventId;
        eff.hookChangedReason = latestWholeUnknown.reason;
      } else if (latestFile) {
        if (latestFile.unknown) {
          eff.hookChangedUnknown = true;
          eff.hookChangedEventId = latestFile.eventId;
          eff.hookChangedReason = latestFile.reason;
        } else {
          eff.postSha256 = latestFile.postSha256;
          eff.hookChangedEventId = latestFile.eventId;
        }
      }
    }
  }
  return out;
}

export type HashFailureCode = "not-regular" | "too-large" | "toctou";

export function hashRegularFile(abs: string): { ok: true; sha: string } | { ok: false; code: HashFailureCode; size: number } {
  const lst = lstatSync(abs);
  const st = statSync(abs);
  if (lst.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
    return { ok: false, code: "not-regular", size: st.size };
  }
  if (st.size > MAX_BLOB_BYTES) {
    return { ok: false, code: "too-large", size: st.size };
  }
  const fd = openSync(abs, constants.O_RDONLY);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.nlink > 1 || fst.size > MAX_BLOB_BYTES || fst.size !== st.size || fst.mtimeMs !== st.mtimeMs) {
      return { ok: false, code: "toctou", size: fst.size };
    }
    const buf = Buffer.alloc(fst.size);
    let offset = 0;
    while (offset < fst.size) {
      const n = readSync(fd, buf, offset, fst.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { ok: true, sha: sha256Hex(buf) };
  } finally {
    closeSync(fd);
  }
}

export function safeReadVerifierFile(
  pathInput: string,
  opts: RunVerifierOptions,
  approvedEffectTargetHash: string | null,
): { ok: true; abs: string; content: string } | { ok: false; reason: string } {
  const sanitized = sanitizePathInput(pathInput);
  if (!sanitized.ok) return { ok: false, reason: sanitized.reason };
  const resolved = resolveInAllowedRoots(opts.projectRoot, opts.allowedRoots ?? [], pathInput);
  if (resolved.status === "escape") return { ok: false, reason: `verifier path escapes allowed roots: ${pathInput}` };
  if (resolved.status === "missing") return { ok: false, reason: `verifier target not found: ${pathInput}` };
  if (resolved.status === "unreadable") return { ok: false, reason: `verifier path unreadable: ${resolved.detail}` };

  const abs = resolved.abs;
  if (isCriticalDeniedPath(abs) || isSecretPath(abs, opts.stateDir)) {
    return { ok: false, reason: `verifier refused restricted path: ${pathInput}` };
  }

  if (!resolved.inProjectRoot) {
    const matchesApprovedEffect =
      approvedEffectTargetHash !== null && approvedEffectTargetHash === hashCanonicalPath(abs);
    if (!opts.allowOutsideReads && !opts.alwaysAllow && !matchesApprovedEffect) {
      return { ok: false, reason: `verifier outside-root read not permitted for ${pathInput}` };
    }
  }

  if (!existsSync(abs)) return { ok: false, reason: `verifier target missing: ${pathInput}` };
  const lst = lstatSync(abs);
  const st = statSync(abs);
  if (lst.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
    return { ok: false, reason: `verifier target is not a regular single-linked file: ${pathInput}` };
  }

  try {
    const res = readFileTool.run(
      { path: abs },
      {
        projectRoot: opts.projectRoot,
        abs,
        allowedRoots: opts.allowedRoots,
        stateDir: opts.stateDir,
        harnessRoot: opts.harnessRoot,
      },
    ) as { content: string; truncated: boolean };
    if (res.truncated) {
      return { ok: false, reason: `verifier target exceeds 64KiB bounded read: ${pathInput}` };
    }
    return { ok: true, abs, content: res.content };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}
