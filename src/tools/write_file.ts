import { z } from "zod";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  containedIn,
  deriveValidate,
  isDotGitWritePath,
  isPolicyWritePath,
  isSecretPath,
  isSelfConfigPath,
  isSelfConfigWritePath,
  resolveInAllowedRoots,
  sanitizePathInput,
  verifyCanonicalExistingChain,
  type EffectClass,
  type ResolvedTarget,
  type ToolDef,
} from "./contracts.ts";
import { lineCounts } from "./line-counts.ts";
import { withPathMemo } from "./path-memo.ts";
import { containsSecretValue, sha256Hex, storeBlob } from "../core/state-dir.ts";

const realpath = realpathSync.native;
export const MAX_WRITE_BYTES = 1_048_576;
export const DEFERRED_LOG_BYTES_THRESHOLD = 65_536;

export const writeFileInputSchema = z.strictObject({
  path: z.string().min(1),
  content: z.string(),
  // null = absent, as checkWritePath has always treated it (`mode ?? "overwrite"`).
  mode: z.enum(["overwrite", "create_only"]).nullish(),
  expectedSha256: z.string().optional(), // hex format: checkWritePath (wire shape is locked by tests)
  expectedMtimeMs: z.number().optional(),
});

export interface WriteFileArgs {
  path: string;
  content: string;
  mode?: "overwrite" | "create_only";
  expectedSha256?: string;
  expectedMtimeMs?: number;
}

export interface WriteFileOutput {
  path: string;
  abs: string;
  existedBefore: boolean;
  preSha256: string | null;
  postSha256: string;
  preSize: number | null;
  postSize: number;
  preMtimeMs: number | null;
  postMtimeMs: number;
  backupBlobRef: string | null;
  backupExcludedReason?: string;
  postBlobRef: string | null;
  createdDirs: string[];
  edit: { path: string; added: number; removed: number };
  newProblems?: string;
}

export function checkWritePath(
  args: unknown,
  projectRoot: string,
  opts?: { allowedRoots?: readonly string[]; stateDir?: string; harnessRoot?: string; autoTier?: boolean },
): (ResolvedTarget & { matchedRootReal: string; inProjectRoot: boolean; autoRoot?: string }) | { reason: string } {
  if (typeof args !== "object" || args === null) return { reason: "args must be an object" };
  const rec = args as Record<string, unknown>;
  if ("contentRef" in rec) {
    return { reason: "external contentRef is forbidden in write_file args" };
  }
  const p = rec.path;
  if (typeof p !== "string" || p.length === 0) return { reason: "path must be a non-empty string" };
  const content = rec.content;
  if (typeof content !== "string") return { reason: "content must be a string" };
  const contentBuf = Buffer.from(content, "utf8");
  if (contentBuf.byteLength > MAX_WRITE_BYTES) {
    return { reason: `content exceeds max write cap (${contentBuf.byteLength}B > ${MAX_WRITE_BYTES}B)` };
  }
  if (contentBuf.includes(0)) {
    return { reason: "binary content refused in write_file: NUL byte detected" };
  }
  if (containsSecretValue(content)) {
    return { reason: "content matching secret value pattern refused in write_file" };
  }
  const mode = rec.mode ?? "overwrite";
  if (mode !== "overwrite" && mode !== "create_only") {
    return { reason: "mode must be 'overwrite' or 'create_only'" };
  }
  if (rec.expectedSha256 !== undefined && (typeof rec.expectedSha256 !== "string" || !/^[0-9a-f]{64}$/.test(rec.expectedSha256))) {
    return { reason: "expectedSha256 must be a 64-char hex sha256 string" };
  }
  if (rec.expectedMtimeMs !== undefined && (typeof rec.expectedMtimeMs !== "number" || !Number.isFinite(rec.expectedMtimeMs))) {
    return { reason: "expectedMtimeMs must be a finite number" };
  }

  const sanitized = sanitizePathInput(p);
  if (!sanitized.ok) return { reason: sanitized.reason };

  const r = resolveInAllowedRoots(projectRoot, opts?.allowedRoots ?? [], p, opts?.autoTier === true ? { autoTier: true } : undefined);
  if (r.status === "escape") return { reason: `path escapes project root: ${p}` };
  if (r.status === "unreadable") return { reason: `path unreachable: ${p} (${r.detail})` };

  const targetAbs = r.status === "ok" ? r.abs : r.candidateAbs;
  const base = targetAbs.split(/[/\\]/).pop() ?? "";
  const dotGitWrite = isDotGitWritePath(targetAbs);
  if (isSecretPath(targetAbs, opts?.stateDir) && !isPolicyWritePath(targetAbs, projectRoot, undefined, opts?.stateDir)) {
    return { reason: `secret file refused: ${base}` };
  }
  const effectiveEffectClass: EffectClass =
    dotGitWrite || isSelfConfigWritePath(targetAbs, opts?.harnessRoot) ? "self_config" : "file_write";

  if (r.status === "ok") {
    let lst;
    let st;
    try {
      lst = lstatSync(targetAbs);
      st = statSync(targetAbs);
    } catch {
      return { reason: `unable to stat existing target: ${p}` };
    }
    if (lst.isSymbolicLink()) return { reason: `symlink target refused: ${p}` };
    if (st.isDirectory()) return { reason: `target is a directory: ${p}` };
    if (!st.isFile()) return { reason: `target is not a regular file: ${p}` };
    if (st.nlink > 1) return { reason: `hardlinked target refused (nlink=${st.nlink}): ${p}` };
    if (mode === "create_only") {
      return { reason: `create_only mode refused: file already exists (${p})` };
    }
    try {
      accessSync(targetAbs, constants.W_OK);
    } catch {
      return { reason: `existing file is read-only or not writable: ${p}` };
    }
    if ((st.mode & 0o222) === 0) {
      return { reason: `existing file mode is read-only: ${p}` };
    }
    if (rec.expectedMtimeMs !== undefined && Math.abs(st.mtimeMs - (rec.expectedMtimeMs as number)) > 1) {
      return { reason: `CAS expectedMtimeMs mismatch on ${p}` };
    }
    if (rec.expectedSha256 !== undefined) {
      const existingBytes = readFileSync(targetAbs);
      const existingSha = sha256Hex(existingBytes);
      if (existingSha !== rec.expectedSha256) {
        return { reason: `CAS expectedSha256 mismatch on ${p}` };
      }
    }
    return {
      abs: targetAbs,
      size: st.size,
      mtimeMs: st.mtimeMs,
      exists: true,
      effectiveEffectClass,
      matchedRootReal: r.matchedRootReal,
      inProjectRoot: r.inProjectRoot,
      ...(r.autoRoot ? { autoRoot: r.autoRoot } : {}),
    };
  }

  if (rec.expectedSha256 !== undefined || rec.expectedMtimeMs !== undefined) {
    return { reason: `CAS precondition failed: target does not exist (${p})` };
  }

  return {
    abs: targetAbs,
    size: contentBuf.byteLength,
    exists: false,
    effectiveEffectClass,
    matchedRootReal: r.matchedRootReal,
    inProjectRoot: r.inProjectRoot,
    ...(r.autoRoot ? { autoRoot: r.autoRoot } : {}),
  };
}

function proposalArgsByteLength(value: unknown): number {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? 0 : Buffer.byteLength(text, "utf8");
  } catch {
    return DEFERRED_LOG_BYTES_THRESHOLD + 1;
  }
}

function shrinkProposalString(s: string, limit: number): string {
  if (s.length <= limit) return s;
  const sha = sha256Hex(Buffer.from(s, "utf8")).slice(0, 16);
  const head = Math.ceil(limit / 2);
  const tail = limit - head;
  return `${s.slice(0, head)}\n[… ${s.length - limit} chars truncated for log; sha ${sha}]\n${s.slice(s.length - tail)}`;
}

function shrinkProposalStrings(value: unknown, limit: number): unknown {
  if (typeof value === "string") return shrinkProposalString(value, limit);
  if (Array.isArray(value)) return value.map((v) => shrinkProposalStrings(v, limit));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = shrinkProposalStrings(v, limit);
    return out;
  }
  return value;
}

function capProposalArgsForLog(args: unknown): unknown {
  if (proposalArgsByteLength(args) <= DEFERRED_LOG_BYTES_THRESHOLD) return args;
  let limit = 8192;
  let cur: unknown = args;
  while (proposalArgsByteLength(cur) > DEFERRED_LOG_BYTES_THRESHOLD && limit >= 16) {
    try {
      cur = shrinkProposalStrings(structuredClone(args), limit);
    } catch {
      break;
    }
    limit = Math.floor(limit / 8);
  }
  if (proposalArgsByteLength(cur) <= DEFERRED_LOG_BYTES_THRESHOLD) return cur;
  try {
    const text = JSON.stringify(args) ?? "";
    return { truncatedForLog: true, bytes: Buffer.byteLength(text, "utf8"), sha256: sha256Hex(Buffer.from(text, "utf8")) };
  } catch {
    return { truncatedForLog: true };
  }
}

export function formatProposalArgsForLog(
  toolName: string,
  args: unknown,
): { logArgs: unknown; deferred: boolean; contentSha256?: string; bytes?: number } {
  if (toolName !== "write_file" || typeof args !== "object" || args === null) {
    return { logArgs: typeof args === "object" && args !== null ? capProposalArgsForLog(args) : args, deferred: false };
  }
  const rec = args as Record<string, unknown>;
  if (typeof rec.content !== "string") return { logArgs: capProposalArgsForLog(args), deferred: false };
  const buf = Buffer.from(rec.content, "utf8");
  if (buf.byteLength <= DEFERRED_LOG_BYTES_THRESHOLD) {
    return { logArgs: capProposalArgsForLog(args), deferred: false, contentSha256: sha256Hex(buf), bytes: buf.byteLength };
  }
  const sha = sha256Hex(buf);
  return {
    deferred: true,
    contentSha256: sha,
    bytes: buf.byteLength,
    logArgs: {
      path: rec.path,
      mode: rec.mode ?? "overwrite",
      bytes: buf.byteLength,
      contentSha256: sha,
      content: "[deferred-over-64k]",
      ...(rec.expectedSha256 !== undefined ? { expectedSha256: rec.expectedSha256 } : {}),
      ...(rec.expectedMtimeMs !== undefined ? { expectedMtimeMs: rec.expectedMtimeMs } : {}),
    },
  };
}

/** Resumed deferred writes carry kernel-added `bytes`/`contentSha256` markers; the gateway must check args without them. */
export function argsForDeferredResumeCheck(args: unknown): unknown {
  if (typeof args !== "object" || args === null) return args;
  const rec = args as Record<string, unknown>;
  if (rec.content !== "[deferred-over-64k]") return args;
  const { bytes: _b, contentSha256: _c, ...rest } = rec;
  return rest;
}

function cleanupEmptyCreatedDirs(createdDirs: string[], rootReal: string): void {
  for (let i = createdDirs.length - 1; i >= 0; i--) {
    const dir = createdDirs[i];
    try {
      if (containedIn(rootReal, dir) && dir !== rootReal && existsSync(dir)) {
        const lst = lstatSync(dir);
        if (!lst.isSymbolicLink() && lst.isDirectory()) {
          rmdirSync(dir);
        }
      }
    } catch {}
  }
}

export const writeFileTool: ToolDef = {
  name: "write_file",
  version: "1.0.0",
  description: "Atomically write a UTF-8 text file.",
  inputSchema: writeFileInputSchema,
  schemaVersion: 1,
  tier: "write",
  effectClass: "file_write",
  reversibility: "reversible",
  paths: ["path"],
  autoGrant: true,
  validate: deriveValidate(writeFileInputSchema, (args, projectRoot) => {
    const r = checkWritePath(args, projectRoot);
    return "reason" in r ? r.reason : null;
  }),
  resolve: (args, projectRoot, opts) => checkWritePath(args, projectRoot, opts),
  run: (args, ctx): WriteFileOutput => {
    const checked = withPathMemo(() =>
      checkWritePath(args, ctx.projectRoot, {
        allowedRoots: ctx.allowedRoots,
        stateDir: ctx.stateDir,
        harnessRoot: ctx.harnessRoot,
      }),
    );
    if ("reason" in checked) {
      throw new Error(checked.reason);
    }
    const rec = args as WriteFileArgs;
    const rootReal = checked.matchedRootReal;
    const targetAbs = checked.abs;
    const contentBuf = Buffer.from(rec.content, "utf8");
    const postSha256 = sha256Hex(contentBuf);

    let existedBefore = false;
    let preSha256: string | null = null;
    let preSize: number | null = null;
    let preMtimeMs: number | null = null;
    let preText = "";
    let backupBlobRef: string | null = null;
    let backupExcludedReason: string | undefined;
    const eligibleForBlobStore =
      Boolean(ctx.stateDir) && withPathMemo(() => !isSecretPath(targetAbs, ctx.stateDir) && !isSelfConfigPath(targetAbs, ctx.harnessRoot));

    if (existsSync(targetAbs)) {
      const lst = lstatSync(targetAbs);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink > 1) {
        throw new Error(`target failed pre-write safety check: ${rec.path}`);
      }
      const leafReal = realpath(targetAbs);
      if (leafReal !== targetAbs || !containedIn(rootReal, leafReal)) {
        throw new Error(`target canonical path mismatch before write: ${rec.path}`);
      }
      const preBytes = readFileSync(targetAbs);
      existedBefore = true;
      preText = preBytes.toString("utf8");
      preSha256 = sha256Hex(preBytes);
      preSize = lst.size;
      preMtimeMs = lst.mtimeMs;
      if (rec.mode === "create_only") {
        throw new Error(`create_only mode refused: file already exists (${rec.path})`);
      }
      if (rec.expectedSha256 !== undefined && preSha256 !== rec.expectedSha256) {
        throw new Error(`CAS expectedSha256 mismatch on ${rec.path}`);
      }
      if (rec.expectedMtimeMs !== undefined && Math.abs(preMtimeMs - rec.expectedMtimeMs) > 1) {
        throw new Error(`CAS expectedMtimeMs mismatch on ${rec.path}`);
      }
      if (eligibleForBlobStore && ctx.stateDir) {
        if (containsSecretValue(preBytes.toString("utf8"))) {
          backupExcludedReason = "secret_value_pattern";
        } else {
          backupBlobRef = storeBlob(ctx.stateDir, preBytes, {
            sourcePath: targetAbs,
            harnessRootReal: ctx.harnessRoot,
          });
        }
      }
    }

    const parentTarget = dirname(targetAbs);
    const relParent = parentTarget.slice(rootReal.length).replace(/^[/\\]+/, "");
    const parentSegments = relParent.length > 0 ? relParent.split(/[/\\]/) : [];
    const createdDirs: string[] = [];
    let curDir = rootReal;

    try {
      for (const seg of parentSegments) {
        const nextDir = join(curDir, seg);
        if (!existsSync(nextDir)) {
          mkdirSync(nextDir, 0o755);
          createdDirs.push(nextDir);
        }
        const lst = lstatSync(nextDir);
        if (lst.isSymbolicLink() || !lst.isDirectory()) {
          throw new Error(`parent directory segment is not a regular directory: ${seg}`);
        }
        const nextReal = realpath(nextDir);
        if (!containedIn(rootReal, nextReal)) {
          throw new Error(`parent directory segment escaped root: ${seg}`);
        }
        curDir = nextReal;
      }

      const verifiedParentReal = realpath(parentTarget);
      if (verifiedParentReal !== curDir || !containedIn(rootReal, verifiedParentReal)) {
        throw new Error(`parent directory changed during write setup: ${rec.path}`);
      }

      const tmpPath = join(verifiedParentReal, `.write-${randomBytes(8).toString("hex")}.tmp`);
      const fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o644);
      try {
        writeSync(fd, contentBuf, 0, contentBuf.byteLength);
        fsyncSync(fd);
        closeSync(fd);
      } catch (e) {
        try {
          closeSync(fd);
        } catch {}
        try {
          unlinkSync(tmpPath);
        } catch {}
        throw e;
      }

      try {
        const recheckParent = realpath(parentTarget);
        const chainCheck = verifyCanonicalExistingChain(rootReal, recheckParent);
        if (recheckParent !== verifiedParentReal || !chainCheck.ok) {
          throw new Error(`TOCTOU detected on parent directory before rename: ${rec.path}`);
        }
        if (existedBefore) {
          if (!existsSync(targetAbs)) {
            throw new Error(`TOCTOU detected: existing target vanished before rename: ${rec.path}`);
          }
          const lstNow = lstatSync(targetAbs);
          if (lstNow.isSymbolicLink() || !lstNow.isFile() || lstNow.nlink > 1) {
            throw new Error(`TOCTOU detected: target became symlink/hardlink before rename: ${rec.path}`);
          }
          const nowBytes = readFileSync(targetAbs);
          if (sha256Hex(nowBytes) !== preSha256) {
            throw new Error(`TOCTOU detected: target hash changed before rename: ${rec.path}`);
          }
        } else if (existsSync(targetAbs)) {
          throw new Error(`TOCTOU detected: target appeared unexpectedly before rename: ${rec.path}`);
        }

        renameSync(tmpPath, targetAbs);
      } catch (e) {
        try {
          unlinkSync(tmpPath);
        } catch {}
        throw e;
      }

      const postStat = lstatSync(targetAbs);
      const postBlobRef =
        eligibleForBlobStore && ctx.stateDir
          ? storeBlob(ctx.stateDir, contentBuf, { sourcePath: targetAbs, harnessRootReal: ctx.harnessRoot })
          : null;

      const rootPref = rootReal.endsWith("\\") || rootReal.endsWith("/") ? rootReal : rootReal + (process.platform === "win32" ? "\\" : "/");
      const relCreatedDirs = createdDirs.map((d) => (d.startsWith(rootPref) ? d.slice(rootPref.length) : d));

      return {
        path: rec.path,
        abs: targetAbs,
        existedBefore,
        preSha256,
        postSha256,
        preSize,
        postSize: postStat.size,
        preMtimeMs,
        postMtimeMs: postStat.mtimeMs,
        backupBlobRef,
        ...(backupExcludedReason ? { backupExcludedReason } : {}),
        postBlobRef,
        createdDirs: relCreatedDirs,
        edit: { path: rec.path, ...lineCounts(preText, rec.content) },
      };
    } catch (e) {
      cleanupEmptyCreatedDirs(createdDirs, rootReal);
      throw e;
    }
  },
};
