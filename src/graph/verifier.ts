import type { SqlDb as Database } from "../core/sqlite.ts";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import { appendEvent, getRollbackIntervals, isSeqRolledBack, readRun } from "../core/event-log.ts";
import { runAlwaysAllow } from "../gateway/grants.ts";
import { defaultRegistry, type ToolRegistry } from "../tools/registry.ts";
import { MAX_BLOB_BYTES, readManifest, sha256Hex } from "../core/state-dir.ts";
import {
  hashCanonicalPath,
  isCriticalDeniedPath,
  isSecretPath,
  resolveInAllowedRoots,
  sanitizePathInput,
  type EffectClass,
} from "../tools/contracts.ts";
import { readFileTool } from "../tools/read_file.ts";
import { readMovedFiles, unscrubHomeDir } from "../core/checkpoint-multipath.ts";
import type { VerifierCheckSpec } from "./nodes.ts";

export interface HostVerifierContext {
  runId: string;
  projectRoot: string;
  allowedRoots?: readonly string[];
  stateDir?: string;
  harnessRoot?: string;
  effectEventId?: number;
  targetPath?: string;
}

export type HostVerifierFn = (
  ctx: HostVerifierContext,
) => Promise<{ passed: boolean; detail?: string }> | { passed: boolean; detail?: string };

export interface RunVerifierOptions {
  db: Database;
  runId: string;
  nodeId: string;
  spec: VerifierCheckSpec;
  projectRoot: string;
  allowedRoots?: readonly string[];
  allowOutsideReads?: boolean;
  alwaysAllow?: boolean;
  registry?: ToolRegistry;
  stateDir?: string;
  harnessRoot?: string;
  verifierHooks?: ReadonlyMap<string, HostVerifierFn>;
}

export interface VerifierOutcome {
  passed: boolean;
  reason: string;
  eventId: number;
}

interface EffectRecord {
  eventId: number;
  seq: number;
  nodeId: string | null;
  tool: string;
  effectClass: EffectClass;
  abs: string | null;
  targetHash: string | null;
  postSha256: string | null;
  humanApprovalId: string | null;
}

function collectActiveEffectRecords(db: Database, runId: string, stateDir?: string): EffectRecord[] {
  const events = readRun(db, runId);
  const intervals = getRollbackIntervals(events);

  const out: EffectRecord[] = [];
  for (const e of events) {
    if (e.kind === "tool.result" && !isSeqRolledBack(e.seq, intervals)) {
      try {
        const p = JSON.parse(e.payload) as {
          ok?: boolean;
          nodeId?: string;
          tool?: string;
          effectClass?: EffectClass;
          targetHash?: string | null;
          targetManifestRef?: string | null;
          humanApprovalId?: string | null;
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
            });
          }
        }
      } catch {}
    }
  }
  return out;
}

function safeReadVerifierFile(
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

export async function executeVerifyNode(optsIn: RunVerifierOptions): Promise<VerifierOutcome> {
  const opts: RunVerifierOptions = {
    ...optsIn,
    alwaysAllow: optsIn.alwaysAllow === true || (optsIn.db && optsIn.runId ? runAlwaysAllow(optsIn.db, optsIn.runId, (optsIn.registry ?? defaultRegistry()).version) : false),
  };
  const { db, runId, nodeId, spec } = opts;
  const activeEffects = collectActiveEffectRecords(db, runId, opts.stateDir);

  let targetEffect: EffectRecord | undefined;
  if (spec.effectEventId !== undefined) {
    targetEffect = activeEffects.find((e) => e.eventId === spec.effectEventId);
  } else if (spec.path) {
    const resolvedSpecPath = resolveInAllowedRoots(opts.projectRoot, opts.allowedRoots ?? [], spec.path);
    const targetHashToMatch =
      resolvedSpecPath.status === "ok"
        ? hashCanonicalPath(resolvedSpecPath.abs)
        : resolvedSpecPath.status === "missing"
          ? hashCanonicalPath(resolvedSpecPath.candidateAbs)
          : null;
    if (targetHashToMatch) {
      for (let i = activeEffects.length - 1; i >= 0; i--) {
        if (
          activeEffects[i].targetHash === targetHashToMatch &&
          (!spec.targetNodeId || activeEffects[i].nodeId === spec.targetNodeId)
        ) {
          targetEffect = activeEffects[i];
          break;
        }
      }
    }
  } else if (spec.targetNodeId) {
    for (let i = activeEffects.length - 1; i >= 0; i--) {
      if (activeEffects[i].nodeId === spec.targetNodeId) {
        targetEffect = activeEffects[i];
        break;
      }
    }
  } else if (activeEffects.length > 0) {
    targetEffect = activeEffects[activeEffects.length - 1];
  }

  const effectsById = new Map(activeEffects.map((e) => [e.eventId, e] as const));
  const coveredIds: number[] = [];
  if (spec.coversEffectEventIds && spec.coversEffectEventIds.length > 0) {
    for (const id of spec.coversEffectEventIds) {
      if (effectsById.has(id)) coveredIds.push(id);
    }
  } else if (targetEffect) {
    coveredIds.push(targetEffect.eventId);
  }

  const fail = (reason: string): VerifierOutcome => {
    const ev = appendEvent(
      db,
      runId,
      "verifier.failed",
      {
        nodeId,
        targetNodeId: spec.targetNodeId ?? null,
        effectEventId: targetEffect?.eventId ?? spec.effectEventId ?? null,
        coversEffectEventIds: coveredIds,
        verifierKind: spec.verifierKind,
        reason,
      },
      { actor: "kernel" },
    );
    return { passed: false, reason, eventId: ev.id };
  };

  if (spec.verifierKind === "noop_read_only") {
    if (targetEffect || activeEffects.length > 0) {
      return fail("noop_read_only verifier rejected: run has non-read active effects");
    }
    const ev = appendEvent(
      db,
      runId,
      "verifier.passed",
      {
        nodeId,
        targetNodeId: spec.targetNodeId ?? null,
        effectEventId: null,
        coversEffectEventIds: [],
        verifiedEffectClass: "read",
        verifiedPaths: [],
        verifiedPathHashes: [],
        verifierKind: "noop_read_only",
      },
      { actor: "kernel" },
    );
    return { passed: true, reason: "noop_read_only verified", eventId: ev.id };
  }

  const pathToCheck = spec.path ?? targetEffect?.abs ?? undefined;
  const approvedOutsideTargetHash =
    targetEffect && targetEffect.humanApprovalId && targetEffect.targetHash ? targetEffect.targetHash : null;

  if (spec.verifierKind === "file_hash") {
    if (!pathToCheck) return fail("file_hash verifier requires path or target file_write effect");
    const sanitized = sanitizePathInput(pathToCheck);
    if (!sanitized.ok) return fail(sanitized.reason);
    const resolved = resolveInAllowedRoots(opts.projectRoot, opts.allowedRoots ?? [], pathToCheck);
    if (resolved.status !== "ok") {
      return fail(`verifier target not found or unreachable: ${pathToCheck}`);
    }
    const abs = resolved.abs;
    if (isCriticalDeniedPath(abs) || isSecretPath(abs, opts.stateDir)) {
      return fail(`verifier refused restricted path: ${pathToCheck}`);
    }
    if (!resolved.inProjectRoot) {
      const matchesApproved = approvedOutsideTargetHash !== null && approvedOutsideTargetHash === hashCanonicalPath(abs);
      if (!opts.allowOutsideReads && !opts.alwaysAllow && !matchesApproved) {
        return fail(`verifier outside-root read not permitted for ${pathToCheck}`);
      }
    }
    const lst = lstatSync(abs);
    const st = statSync(abs);
    if (lst.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
      return fail(`verifier target is not a regular single-linked file: ${pathToCheck}`);
    }
    if (st.size > MAX_BLOB_BYTES) {
      return fail(`verifier target exceeds max size (${st.size}B > ${MAX_BLOB_BYTES}B): ${pathToCheck}`);
    }
    const fd = openSync(abs, constants.O_RDONLY);
    let buf: Buffer;
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile() || fst.nlink > 1 || fst.size > MAX_BLOB_BYTES || fst.size !== st.size || fst.mtimeMs !== st.mtimeMs) {
        return fail(`verifier TOCTOU or invalid file descriptor state on: ${pathToCheck}`);
      }
      buf = Buffer.alloc(fst.size);
      let offset = 0;
      while (offset < fst.size) {
        const n = readSync(fd, buf, offset, fst.size - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
    } finally {
      closeSync(fd);
    }
    const actualSha = sha256Hex(buf);
    const expectedSha = spec.expectedSha256 ?? targetEffect?.postSha256 ?? null;
    if (!expectedSha) return fail("file_hash verifier missing expectedSha256 and target postSha256");
    if (actualSha !== expectedSha) {
      return fail(`file_hash mismatch: expected ${expectedSha}, got ${actualSha}`);
    }
    const ev = appendEvent(
      db,
      runId,
      "verifier.passed",
      {
        nodeId,
        targetNodeId: spec.targetNodeId ?? null,
        effectEventId: targetEffect?.eventId ?? null,
        coversEffectEventIds: coveredIds,
        verifiedEffectClass: targetEffect?.effectClass ?? "file_write",
        verifiedPaths: [abs],
        verifiedPathHashes: [hashCanonicalPath(abs)],
        postSha256: actualSha,
        verifierKind: "file_hash",
      },
      { actor: "kernel" },
    );
    return { passed: true, reason: "file_hash matched", eventId: ev.id };
  }

  if (spec.verifierKind === "effects_hash") {
    const writeEffects = activeEffects.filter((e) => e.effectClass === "file_write" || e.tool === "write_file");
    if (writeEffects.length === 0) {
      const ev = appendEvent(
        db,
        runId,
        "verifier.passed",
        {
          nodeId,
          targetNodeId: spec.targetNodeId ?? null,
          effectEventId: null,
          coversEffectEventIds: [],
          verifiedEffectClass: "file_write",
          verifiedPaths: [],
          verifiedPathHashes: [],
          verifierKind: "effects_hash",
        },
        { actor: "kernel" },
      );
      return { passed: true, reason: "effects_hash matched no write effects", eventId: ev.id };
    }
    const latestByTarget = new Map<string, EffectRecord>();
    for (const e of writeEffects) {
      if (!e.targetHash) return fail(`effects_hash cannot verify effect without target (event ${e.eventId})`);
      const prev = latestByTarget.get(e.targetHash);
      if (!prev || e.seq > prev.seq) latestByTarget.set(e.targetHash, e);
    }
    for (const eff of latestByTarget.values()) {
      if (!eff.abs) return fail(`effects_hash cannot verify effect without path (event ${eff.eventId})`);
      if (eff.postSha256) {
        let lst;
        let st;
        try {
          lst = lstatSync(eff.abs);
          st = statSync(eff.abs);
        } catch {
          return fail(`effects_hash mismatch: target missing: ${eff.abs}`);
        }
        if (lst.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
          return fail(`effects_hash mismatch: target is not a regular single-linked file: ${eff.abs}`);
        }
        if (st.size > MAX_BLOB_BYTES) {
          return fail(`effects_hash mismatch: target exceeds max size (${st.size}B > ${MAX_BLOB_BYTES}B): ${eff.abs}`);
        }
        const fd = openSync(eff.abs, constants.O_RDONLY);
        let buf: Buffer;
        try {
          const fst = fstatSync(fd);
          if (!fst.isFile() || fst.nlink > 1 || fst.size > MAX_BLOB_BYTES || fst.size !== st.size || fst.mtimeMs !== st.mtimeMs) {
            return fail(`effects_hash mismatch: TOCTOU or invalid file descriptor state on: ${eff.abs}`);
          }
          buf = Buffer.alloc(fst.size);
          let offset = 0;
          while (offset < fst.size) {
            const n = readSync(fd, buf, offset, fst.size - offset, offset);
            if (n <= 0) break;
            offset += n;
          }
        } finally {
          closeSync(fd);
        }
        const actualSha = sha256Hex(buf);
        if (actualSha !== eff.postSha256) {
          return fail(`effects_hash mismatch: expected ${eff.postSha256}, got ${actualSha}: ${eff.abs}`);
        }
      } else if (existsSync(eff.abs)) {
        return fail(`effects_hash mismatch: deleted target still present: ${eff.abs}`);
      }
    }
    const seenEvents = new Set<number>();
    const covers: number[] = [];
    for (const e of writeEffects) {
      if (!seenEvents.has(e.eventId)) {
        seenEvents.add(e.eventId);
        covers.push(e.eventId);
      }
    }
    const pathSet = new Set<string>();
    const hashSet = new Set<string>();
    for (const e of writeEffects) {
      if (e.abs) pathSet.add(e.abs);
      if (e.targetHash) hashSet.add(e.targetHash);
    }
    const ev = appendEvent(
      db,
      runId,
      "verifier.passed",
      {
        nodeId,
        targetNodeId: spec.targetNodeId ?? null,
        effectEventId: writeEffects[writeEffects.length - 1]!.eventId,
        coversEffectEventIds: covers,
        verifiedEffectClass: "file_write",
        verifiedPaths: [...pathSet],
        verifiedPathHashes: [...hashSet],
        verifierKind: "effects_hash",
      },
      { actor: "kernel" },
    );
    return { passed: true, reason: `effects_hash matched ${covers.length} effect(s)`, eventId: ev.id };
  }

  if (spec.verifierKind === "json_valid" || spec.verifierKind === "schema_check") {
    if (!pathToCheck) return fail(`${spec.verifierKind} verifier requires path or target file_write effect`);
    const readRes = safeReadVerifierFile(pathToCheck, opts, approvedOutsideTargetHash);
    if (!readRes.ok) return fail(readRes.reason);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readRes.content);
    } catch (e) {
      return fail(`invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (spec.verifierKind === "schema_check" && spec.requiredKeys && spec.requiredKeys.length > 0) {
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return fail("schema_check expected a JSON object");
      }
      for (const reqKey of spec.requiredKeys) {
        if (!Object.prototype.hasOwnProperty.call(parsed, reqKey)) {
          return fail(`schema_check missing required key: ${reqKey}`);
        }
      }
    }
    const actualSha = sha256Hex(Buffer.from(readRes.content, "utf8"));
    if (targetEffect?.postSha256 && actualSha !== targetEffect.postSha256) {
      return fail(`file content drifted from effect postSha256`);
    }
    const ev = appendEvent(
      db,
      runId,
      "verifier.passed",
      {
        nodeId,
        targetNodeId: spec.targetNodeId ?? null,
        effectEventId: targetEffect?.eventId ?? null,
        coversEffectEventIds: coveredIds,
        verifiedEffectClass: targetEffect?.effectClass ?? "file_write",
        verifiedPaths: [readRes.abs],
        verifiedPathHashes: [hashCanonicalPath(readRes.abs)],
        postSha256: actualSha,
        verifierKind: spec.verifierKind,
      },
      { actor: "kernel" },
    );
    return { passed: true, reason: `${spec.verifierKind} passed`, eventId: ev.id };
  }

  if (spec.verifierKind === "host_hook") {
    if (!spec.hookName || !opts.verifierHooks?.has(spec.hookName)) {
      return fail(`unknown or un-registered host verifier hook: ${String(spec.hookName)}`);
    }
    const fn = opts.verifierHooks.get(spec.hookName)!;
    let resolvedAbs: string | undefined;
    if (pathToCheck) {
      const r = safeReadVerifierFile(pathToCheck, opts, approvedOutsideTargetHash);
      if (!r.ok) return fail(r.reason);
      resolvedAbs = r.abs;
    }
    const res = await fn({
      runId,
      projectRoot: opts.projectRoot,
      allowedRoots: opts.allowedRoots,
      stateDir: opts.stateDir,
      harnessRoot: opts.harnessRoot,
      effectEventId: targetEffect?.eventId,
      targetPath: resolvedAbs,
    });
    if (!res.passed) {
      return fail(res.detail ?? `host verifier hook '${spec.hookName}' failed`);
    }
    const verifiedPaths = resolvedAbs ? [resolvedAbs] : targetEffect?.abs ? [targetEffect.abs] : [];
    const ev = appendEvent(
      db,
      runId,
      "verifier.passed",
      {
        nodeId,
        targetNodeId: spec.targetNodeId ?? null,
        effectEventId: targetEffect?.eventId ?? null,
        coversEffectEventIds: coveredIds,
        verifiedEffectClass: targetEffect?.effectClass ?? "file_write",
        verifiedPaths,
        verifiedPathHashes: verifiedPaths.map((p) => hashCanonicalPath(p)),
        verifierKind: "host_hook",
        hookName: spec.hookName,
      },
      { actor: "kernel" },
    );
    return { passed: true, reason: res.detail ?? "host_hook passed", eventId: ev.id };
  }

  return fail(`unsupported verifierKind: ${String(spec.verifierKind)}`);
}

export function verifyCompletionIntegrity(
  db: Database,
  runId: string,
  stateDir?: string,
  opts?: { tier?: "direct" | "plan" | "auto" },
): { ok: true } | { ok: false; unverifiedEventIds: number[]; reason: string } {
  const runRow = db.query("SELECT tier FROM runs WHERE id = ?").get(runId) as { tier: string } | null;
  const effectiveTier = opts?.tier ?? runRow?.tier ?? "direct";
  const isAuto = effectiveTier === "auto";

  const events = readRun(db, runId);
  const intervals = getRollbackIntervals(events);

  for (const e of events) {
    if (isSeqRolledBack(e.seq, intervals)) continue;
    if (e.kind === "unconfirmed_effect") {
      return {
        ok: false,
        unverifiedEventIds: [e.id],
        reason: `unverified_effect: unconfirmed_effect (event ${e.id}) prevents succeeded status`,
      };
    }
  }

  const activeEffects = collectActiveEffectRecords(db, runId, stateDir);
  if (activeEffects.length === 0) return { ok: true };

  const validVerifiedEventIds = new Set<number>();
  const humanAckedUnverifiedIds = new Set<number>();
  const pathToVerifiedEffects = new Map<string, Set<number>>();
  const effectsById = new Map(activeEffects.map((x) => [x.eventId, x] as const));

  for (const e of events) {
    if (isSeqRolledBack(e.seq, intervals)) continue;
    if (e.kind === "tool.result") {
      const eff = effectsById.get(e.id);
      if (eff && eff.targetHash) {
        const priorSet = pathToVerifiedEffects.get(eff.targetHash);
        if (priorSet) {
          for (const oldId of priorSet) {
            validVerifiedEventIds.delete(oldId);
          }
          priorSet.clear();
        }
      }
    } else if (e.kind === "ask.resolved" && (e.actor === "user" || e.actor === "kernel") && !isAuto) {
      try {
        const p = JSON.parse(e.payload) as { ackUnverifiedEffectIds?: unknown; humanApprovalId?: unknown };
        if (typeof p.humanApprovalId === "string" && p.humanApprovalId.length > 0 && Array.isArray(p.ackUnverifiedEffectIds)) {
          for (const id of p.ackUnverifiedEffectIds) {
            if (typeof id === "number") humanAckedUnverifiedIds.add(id);
          }
        }
      } catch {}
    } else if (e.kind === "verifier.passed" && e.actor === "kernel") {
      try {
        const p = JSON.parse(e.payload) as {
          effectEventId?: number | null;
          coversEffectEventIds?: number[];
          verifiedPathHashes?: string[];
          verifierKind?: string;
        };
        const ids: number[] = [];
        if (typeof p.effectEventId === "number") ids.push(p.effectEventId);
        if (Array.isArray(p.coversEffectEventIds)) {
          for (const cid of p.coversEffectEventIds) {
            if (typeof cid === "number" && !ids.includes(cid)) ids.push(cid);
          }
        }
        const pathHashes = Array.isArray(p.verifiedPathHashes) ? p.verifiedPathHashes : [];
        for (const id of ids) {
          const eff = effectsById.get(id);
          if (!eff) continue;
          if (eff.targetHash && p.verifierKind !== "host_hook" && !pathHashes.includes(eff.targetHash)) {
            continue;
          }
          validVerifiedEventIds.add(id);
          const hashesToBind = eff.targetHash ? [eff.targetHash, ...pathHashes] : pathHashes;
          for (const ph of hashesToBind) {
            let s = pathToVerifiedEffects.get(ph);
            if (!s) {
              s = new Set();
              pathToVerifiedEffects.set(ph, s);
            }
            s.add(id);
          }
        }
      } catch {}
    }
  }

  const latestFileWriteByTargetHash = new Map<string, EffectRecord>();
  for (const eff of activeEffects) {
    if ((eff.effectClass === "file_write" || eff.tool === "write_file") && eff.targetHash) {
      latestFileWriteByTargetHash.set(eff.targetHash, eff);
    }
  }

  const unverifiedEventIds: number[] = [];
  for (const eff of activeEffects) {
    if (validVerifiedEventIds.has(eff.eventId)) continue;
    if ((eff.effectClass === "file_write" || eff.tool === "write_file") && eff.targetHash) {
      const finalWrite = latestFileWriteByTargetHash.get(eff.targetHash);
      if (finalWrite && finalWrite.eventId !== eff.eventId && validVerifiedEventIds.has(finalWrite.eventId)) {
        continue;
      }
    }
    if (!isAuto && eff.humanApprovalId && eff.tool !== "write_file" && eff.effectClass !== "file_write") {
      continue;
    }
    if (!isAuto && humanAckedUnverifiedIds.has(eff.eventId)) {
      continue;
    }
    unverifiedEventIds.push(eff.eventId);
  }

  if (unverifiedEventIds.length > 0) {
    return {
      ok: false,
      unverifiedEventIds,
      reason: `unverified_effect: active effect event(s) [${unverifiedEventIds.join(", ")}] lack non-invalidated verifier.passed`,
    };
  }

  return { ok: true };
}
