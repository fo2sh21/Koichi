import type { SqlDb as Database } from "../core/sqlite.ts";
import { existsSync } from "node:fs";
import { appendEvent } from "../core/event-log.ts";
import { runAlwaysAllow } from "../gateway/grants.ts";
import { defaultRegistry, type ToolRegistry } from "../tools/registry.ts";
import { MAX_BLOB_BYTES, sha256Hex } from "../core/state-dir.ts";
import {
  hashCanonicalPath,
  isCriticalDeniedPath,
  isSecretPath,
  resolveInAllowedRoots,
  sanitizePathInput,
} from "../tools/contracts.ts";
import type { VerifierCheckSpec } from "./nodes.ts";
import { collectActiveEffectRecords, hashRegularFile, safeReadVerifierFile, type EffectRecord } from "./verifier-effects.ts";
export { verifyCompletionIntegrity } from "./verifier-integrity.ts";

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
  registry: ToolRegistry;
  stateDir?: string;
  harnessRoot?: string;
  verifierHooks?: ReadonlyMap<string, HostVerifierFn>;
}

export interface VerifierOutcome {
  passed: boolean;
  reason: string;
  eventId: number;
}

export async function executeVerifyNode(optsIn: RunVerifierOptions): Promise<VerifierOutcome> {
  const opts: RunVerifierOptions = {
    ...optsIn,
    alwaysAllow: optsIn.alwaysAllow === true || (optsIn.db && optsIn.runId ? runAlwaysAllow(optsIn.db, optsIn.runId, optsIn.registry.version) : false),
  };
  const { db, runId, nodeId, spec } = opts;
  const activeEffects = collectActiveEffectRecords(db, runId, opts.stateDir);

  const effectsById = new Map(activeEffects.map((e) => [e.eventId, e] as const));
  const lastByNodeId = new Map<string, EffectRecord>();
  const byTargetHash = new Map<string, EffectRecord[]>();
  for (const e of activeEffects) {
    if (e.nodeId) lastByNodeId.set(e.nodeId, e);
    if (e.targetHash) {
      const list = byTargetHash.get(e.targetHash);
      if (list) list.push(e);
      else byTargetHash.set(e.targetHash, [e]);
    }
  }

  let targetEffect: EffectRecord | undefined;
  if (spec.effectEventId !== undefined) {
    targetEffect = effectsById.get(spec.effectEventId);
  } else if (spec.path) {
    const resolvedSpecPath = resolveInAllowedRoots(opts.projectRoot, opts.allowedRoots ?? [], spec.path);
    const targetHashToMatch =
      resolvedSpecPath.status === "ok"
        ? hashCanonicalPath(resolvedSpecPath.abs)
        : resolvedSpecPath.status === "missing"
          ? hashCanonicalPath(resolvedSpecPath.candidateAbs)
          : null;
    if (targetHashToMatch) {
      const candidates = byTargetHash.get(targetHashToMatch);
      if (candidates) {
        for (let i = candidates.length - 1; i >= 0; i--) {
          if (!spec.targetNodeId || candidates[i].nodeId === spec.targetNodeId) {
            targetEffect = candidates[i];
            break;
          }
        }
      }
    }
  } else if (spec.targetNodeId) {
    targetEffect = lastByNodeId.get(spec.targetNodeId);
  } else if (activeEffects.length > 0) {
    targetEffect = activeEffects[activeEffects.length - 1];
  }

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
    const hashed = hashRegularFile(abs);
    if (!hashed.ok) {
      if (hashed.code === "not-regular") return fail(`verifier target is not a regular single-linked file: ${pathToCheck}`);
      if (hashed.code === "too-large") return fail(`verifier target exceeds max size (${hashed.size}B > ${MAX_BLOB_BYTES}B): ${pathToCheck}`);
      return fail(`verifier TOCTOU or invalid file descriptor state on: ${pathToCheck}`);
    }
    const actualSha = hashed.sha;
    if (!spec.expectedSha256 && targetEffect?.hookChangedUnknown) {
      return fail(`file_hash cannot verify effect: hook.changed (event ${targetEffect.hookChangedEventId}) ${targetEffect.hookChangedReason ?? "exceeded 2000 files"}`);
    }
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
      if (eff.hookChangedUnknown) {
        return fail(`effects_hash cannot verify effect: hook.changed (event ${eff.hookChangedEventId}) ${eff.hookChangedReason ?? "exceeded 2000 files"}`);
      }
      if (eff.postSha256) {
        let hashed: ReturnType<typeof hashRegularFile>;
        try {
          hashed = hashRegularFile(eff.abs);
        } catch {
          return fail(`effects_hash mismatch: target missing: ${eff.abs}`);
        }
        if (!hashed.ok) {
          if (hashed.code === "not-regular") return fail(`effects_hash mismatch: target is not a regular single-linked file: ${eff.abs}`);
          if (hashed.code === "too-large") return fail(`effects_hash mismatch: target exceeds max size (${hashed.size}B > ${MAX_BLOB_BYTES}B): ${eff.abs}`);
          return fail(`effects_hash mismatch: TOCTOU or invalid file descriptor state on: ${eff.abs}`);
        }
        const actualSha = hashed.sha;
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
    if (targetEffect?.hookChangedUnknown) {
      return fail(`${spec.verifierKind} cannot verify effect: hook.changed (event ${targetEffect.hookChangedEventId}) ${targetEffect.hookChangedReason ?? "exceeded 2000 files"}`);
    }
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
