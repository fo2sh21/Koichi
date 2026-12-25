import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
  closeSync,
  fsyncSync,
  constants,
} from "node:fs";
import { homedir, uptime } from "node:os";
import { dirname, join, resolve } from "node:path";
import { APP_DIR, STATE_DIR_ENV } from "./app-name.ts";
import { hasObject as hasPackObject, readObject as readPackObject } from "./store/packs.ts";
import { isZombiePid } from "./pid-zombie.ts";
import { hasSecretValue } from "./scrub.ts";
import { withPathMemo } from "../tools/path-memo.ts";
import { containedIn, isSecretPath, isSelfConfigPath } from "../tools/contracts.ts";

const realpath = realpathSync.native;
export const MAX_BLOB_BYTES = 1_048_576; // must match MAX_WRITE_BYTES
export const BOOT_EPOCH_TOLERANCE_MS = 5_000;
export const PROCESS_START_TOKEN = `${process.pid}-${Math.round(Date.now() - process.uptime() * 1000)}`;

let cachedBootId: string | null = null;

export function getHostBootIdentity(): { bootId: string; bootEpochMs: number } {
  const bootEpochMs = Math.round(Date.now() - uptime() * 1000);
  if (cachedBootId) return { bootId: cachedBootId, bootEpochMs };
  if (process.platform === "win32") {
    try {
      const proc = spawnSync("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      if (proc.status === 0) {
        const out = Buffer.from(proc.stdout).toString("utf8");
        const m = /MachineGuid\s+REG_SZ\s+([^\r\n\s]+)/i.exec(out);
        if (m && m[1]) {
          cachedBootId = `win32-${m[1].trim().toLowerCase()}`;
          return { bootId: cachedBootId, bootEpochMs };
        }
      }
    } catch {}
  } else {
    try {
      if (existsSync("/proc/sys/kernel/random/boot_id")) {
        cachedBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
        return { bootId: cachedBootId, bootEpochMs };
      }
    } catch {}
  }
  cachedBootId = `host-${process.platform}-${process.arch}`;
  return { bootId: cachedBootId, bootEpochMs };
}

export interface BootProcessIdentity {
  pid?: number;
  bootId?: string;
  bootEpochMs?: number;
  processStartToken?: string;
}

export function isLockProcessRecordAlive(rec: BootProcessIdentity): boolean {
  if (typeof rec.bootId !== "string" || typeof rec.bootEpochMs !== "number") return false;
  const cur = getHostBootIdentity();
  if (rec.bootId !== cur.bootId) return false;
  if (Math.abs(rec.bootEpochMs - cur.bootEpochMs) > BOOT_EPOCH_TOLERANCE_MS) return false;
  if (typeof rec.pid !== "number" || !isPidAlive(rec.pid)) return false;
  if (rec.pid === process.pid && rec.processStartToken !== PROCESS_START_TOKEN) return false;
  return true;
}

export interface StateDirPaths {
  stateDir: string;
  locksDir: string;
  runLocksDir: string;
  manifestsDir: string;
  blobsDir: string;
  stagingDir: string;
}

export function localKeyDir(): string {
  const override = process.env.KOICHI_KEY_DIR;
  if (override && override.length > 0) return override;
  return join(homedir(), APP_DIR, "keys");
}

export function defaultStateDir(): string {
  return process.env[STATE_DIR_ENV] || join(homedir(), APP_DIR, "state");
}

export function ensureSafeDir(dirPath: string): string {
  requireRegularDir(dirPath);
  return realpath(dirPath);
}

function requireRegularDir(dirPath: string): string {
  let st = lstatSync(dirPath, { throwIfNoEntry: false });
  if (st === undefined) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    st = lstatSync(dirPath);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`state directory is not a regular directory: ${dirPath}`);
  }
  return dirPath;
}

/** Checks only the folders on the way to `parts`; a regular folder inside a canonical one is itself canonical. */
export function ensureStateSubdir(stateDirInput: string | undefined, ...parts: string[]): string {
  let dir = ensureSafeDir(resolve(stateDirInput ?? defaultStateDir()));
  for (const part of parts) dir = requireRegularDir(join(dir, part));
  return dir;
}

export function initStateDir(stateDirInput?: string, projectRoot?: string): StateDirPaths {
  const raw = resolve(stateDirInput ?? defaultStateDir());
  const stateDir = ensureSafeDir(raw);
  if (projectRoot) {
    let rootReal: string | null = null;
    try {
      rootReal = realpath(resolve(projectRoot));
    } catch {
      rootReal = resolve(projectRoot);
    }
    if (containedIn(rootReal, stateDir) || containedIn(stateDir, rootReal)) {
      throw new Error(`stateDir (${stateDir}) must be disjoint from projectRoot (${rootReal})`);
    }
  }
  const locksDir = requireRegularDir(join(stateDir, "locks"));
  const runLocksDir = requireRegularDir(join(locksDir, "runs"));
  const manifestsDir = requireRegularDir(join(stateDir, "manifests"));
  const blobsDir = requireRegularDir(join(stateDir, "blobs"));
  const stagingDir = requireRegularDir(join(stateDir, "staging"));
  return { stateDir, locksDir, runLocksDir, manifestsDir, blobsDir, stagingDir };
}

/** Creates nothing; must resolve the same default as `initStateDir` so liveness checks look where locks are written. */
export function existingStateSubdir(stateDirInput: string | undefined, ...parts: string[]): string | null {
  let dir = resolve(stateDirInput ?? defaultStateDir());
  for (const part of ["", ...parts]) {
    if (part) dir = join(dir, part);
    if (!existsSync(dir)) return null;
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  }
  return realpath(dir);
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function containsSecretValue(text: string): boolean {
  return hasSecretValue(text);
}

export interface AtomicFsOps {
  openSync: typeof openSync;
  writeSync: typeof writeSync;
  fsyncSync: typeof fsyncSync;
  closeSync: typeof closeSync;
  renameSync: typeof renameSync;
  unlinkSync: typeof unlinkSync;
}

export function writeTmpThenRename(
  tmp: string,
  target: string,
  data: Buffer,
  mode: number,
  ops: Partial<AtomicFsOps> = {},
): void {
  const o_open = ops.openSync ?? openSync;
  const o_write = ops.writeSync ?? writeSync;
  const o_fsync = ops.fsyncSync ?? fsyncSync;
  const o_close = ops.closeSync ?? closeSync;
  const o_rename = ops.renameSync ?? renameSync;
  const o_unlink = ops.unlinkSync ?? unlinkSync;
  const fd = o_open(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, mode);
  try {
    try {
      o_write(fd, data, 0, data.byteLength);
      o_fsync(fd);
    } finally {
      o_close(fd);
    }
    o_rename(tmp, target);
  } catch (e) {
    try {
      o_unlink(tmp);
    } catch {}
    throw e;
  }
}

function writeAtomicCAS(dirReal: string, hashHex: string, data: Buffer): string {
  if (!/^[0-9a-f]{64}$/.test(hashHex)) {
    throw new Error(`invalid content-addressed sha256 ref: ${hashHex}`);
  }
  const target = join(dirReal, hashHex);
  if (existsSync(target)) {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
      throw new Error(`corrupt or symlinked CAS entry: ${target}`);
    }
    return hashHex;
  }
  const tmp = join(dirReal, `.tmp-${hashHex.slice(0, 12)}-${randomBytes(6).toString("hex")}`);
  try {
    writeTmpThenRename(tmp, target, data, 0o600);
  } catch (e) {
    if (!existsSync(target)) throw e;
  }
  return hashHex;
}

export function writeManifest(stateDirInput: string | undefined, value: unknown): string {
  const manifestsDir = ensureStateSubdir(stateDirInput, "manifests");
  const json = JSON.stringify(value);
  const buf = Buffer.from(json, "utf8");
  const hash = sha256Hex(buf);
  writeAtomicCAS(manifestsDir, hash, buf);
  return hash;
}

export function readManifest<T = unknown>(stateDirInput: string | undefined, ref: string): T {
  if (!/^[0-9a-f]{64}$/.test(ref)) {
    throw new Error(`invalid manifestRef: ${ref}`);
  }
  // Readers create nothing, so audit and replay leave a state dir untouched.
  const manifestsDir = existingStateSubdir(stateDirInput, "manifests");
  if (!manifestsDir) throw new Error(`manifest not found: ${ref}`);
  const target = join(manifestsDir, ref);
  const st = lstatSync(target);
  if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
    throw new Error(`manifest is symlinked or hardlinked: ${target}`);
  }
  const buf = readFileSync(target);
  if (sha256Hex(buf) !== ref) {
    throw new Error(`manifest hash mismatch for ${ref}`);
  }
  return JSON.parse(buf.toString("utf8")) as T;
}

export interface StoreBlobOptions {
  sourcePath?: string;
  harnessRootReal?: string;
  allowBinary?: boolean;
}

export function storeBlob(stateDirInput: string | undefined, content: string | Buffer, opts: StoreBlobOptions = {}): string {
  const blobsDir = ensureStateSubdir(stateDirInput, "blobs");
  const stateDir = dirname(blobsDir);
  if (opts.sourcePath) {
    const source = opts.sourcePath;
    withPathMemo(() => {
      if (isSecretPath(source, stateDir)) throw new Error(`blob store refused secret path: ${source}`);
      if (isSelfConfigPath(source, opts.harnessRootReal)) throw new Error(`blob store refused self-config path: ${source}`);
    });
  }
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  if (buf.byteLength > MAX_BLOB_BYTES) {
    throw new Error(`blob size ${buf.byteLength}B exceeds cap ${MAX_BLOB_BYTES}B`);
  }
  if (!opts.allowBinary && buf.includes(0)) {
    throw new Error("blob store refused binary content: NUL byte detected");
  }
  const text = typeof content === "string" ? content : buf.toString("utf8");
  if (containsSecretValue(text)) {
    throw new Error("blob store refused content matching secret value pattern");
  }
  const hash = sha256Hex(buf);
  writeAtomicCAS(blobsDir, hash, buf);
  return hash;
}

export function readBlob(stateDirInput: string | undefined, ref: string): Buffer {
  if (!/^[0-9a-f]{64}$/.test(ref)) {
    throw new Error(`invalid blobRef: ${ref}`);
  }
  const blobsDir = existingStateSubdir(stateDirInput, "blobs");
  if (blobsDir) {
    const target = join(blobsDir, ref);
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(target);
    } catch {
      st = null;
    }
    if (st !== null) {
      if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
        throw new Error(`blob is symlinked or hardlinked: ${target}`);
      }
      const buf = readFileSync(target);
      if (buf.byteLength > MAX_BLOB_BYTES) {
        throw new Error(`blob exceeds size cap: ${buf.byteLength}`);
      }
      if (sha256Hex(buf) !== ref) {
        throw new Error(`blob hash mismatch for ${ref}`);
      }
      return buf;
    }
  }
  if (hasPackObject(stateDirInput, ref)) {
    const obj = readPackObject(stateDirInput, ref);
    if (obj.kind === "blob") return obj.data;
  }
  throw new Error(`blob not found: ${ref}`);
}

export interface StagedWritePayload {
  proposalId: number;
  path: string;
  mode: "overwrite" | "create_only";
  contentSha256: string;
  content: string;
  expectedSha256?: string;
  expectedMtimeMs?: number;
}

export interface StagingPathOptions {
  canonicalAbs?: string;
  harnessRootReal?: string;
}

export function writeStagingPayload(
  stateDirInput: string | undefined,
  staged: StagedWritePayload,
  opts: StagingPathOptions = {},
): string {
  const stagingDir = ensureStateSubdir(stateDirInput, "staging");
  const stateDir = dirname(stagingDir);
  if (!Number.isSafeInteger(staged.proposalId) || staged.proposalId < 0) {
    throw new Error(`invalid proposalId for staging: ${staged.proposalId}`);
  }
  const pathToValidate = opts.canonicalAbs ?? staged.path;
  if (
    isSecretPath(staged.path, stateDir) ||
    isSecretPath(pathToValidate, stateDir) ||
    isSelfConfigPath(staged.path, opts.harnessRootReal) ||
    isSelfConfigPath(pathToValidate, opts.harnessRootReal)
  ) {
    throw new Error(`staging refused restricted path: ${staged.path}`);
  }
  const contentBuf = Buffer.from(staged.content, "utf8");
  if (contentBuf.byteLength > MAX_BLOB_BYTES) {
    throw new Error(`staging content ${contentBuf.byteLength}B exceeds ${MAX_BLOB_BYTES}B`);
  }
  if (contentBuf.includes(0)) {
    throw new Error("staging refused binary content: NUL byte detected");
  }
  if (containsSecretValue(staged.content)) {
    throw new Error("staging refused content matching secret value pattern");
  }
  const actualSha = sha256Hex(contentBuf);
  if (actualSha !== staged.contentSha256) {
    throw new Error(`staging contentSha256 mismatch: expected ${staged.contentSha256}, got ${actualSha}`);
  }
  const target = join(stagingDir, `${staged.proposalId}.json`);
  const tmp = join(stagingDir, `.tmp-stage-${staged.proposalId}-${randomBytes(6).toString("hex")}`);
  const data = Buffer.from(JSON.stringify(staged), "utf8");
  writeTmpThenRename(tmp, target, data, 0o600);
  return target;
}

export function promoteStagingToBlob(
  stateDirInput: string | undefined,
  proposalId: number,
  expectedSha256: string,
  opts: StagingPathOptions = {},
): StagedWritePayload {
  if (!/^[0-9a-f]{64}$/.test(expectedSha256)) {
    throw new Error(`invalid expectedSha256 for staging promotion: ${expectedSha256}`);
  }
  const stagingDir = ensureStateSubdir(stateDirInput, "staging");
  const target = join(stagingDir, `${proposalId}.json`);
  const st = lstatSync(target);
  if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
    throw new Error(`staging file is symlinked or hardlinked: ${target}`);
  }
  const raw = readFileSync(target, "utf8");
  const parsed = JSON.parse(raw) as StagedWritePayload;
  const contentBuf = Buffer.from(parsed.content, "utf8");
  const actualSha = sha256Hex(contentBuf);
  if (actualSha !== expectedSha256 || parsed.contentSha256 !== expectedSha256) {
    throw new Error(`staged payload sha256 mismatch on promotion for proposal ${proposalId}`);
  }
  storeBlob(stateDirInput, contentBuf, {
    sourcePath: opts.canonicalAbs ?? parsed.path,
    harnessRootReal: opts.harnessRootReal,
  });
  try {
    unlinkSync(target);
  } catch {}
  return parsed;
}

export function discardStagingPayload(stateDirInput: string | undefined, proposalId: number): void {
  const stagingDir = ensureStateSubdir(stateDirInput, "staging");
  const target = join(stagingDir, `${proposalId}.json`);
  try {
    if (existsSync(target)) unlinkSync(target);
  } catch {}
}

export function acquireRunProcessLock(stateDirInput: string | undefined, runId: string): string {
  const runLocksDir = ensureStateSubdir(stateDirInput, "locks", "runs");
  const safeId = Buffer.from(runId, "utf8").toString("hex");
  const lockPath = join(runLocksDir, `${safeId}.lock`);
  const { bootId, bootEpochMs } = getHostBootIdentity();
  const payload = JSON.stringify({
    runId,
    pid: process.pid,
    bootId,
    bootEpochMs,
    processStartToken: PROCESS_START_TOKEN,
    createdAtMs: Date.now(),
  });
  try {
    const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      writeSync(fd, Buffer.from(payload, "utf8"));
    } finally {
      closeSync(fd);
    }
  } catch {
    if (isRunProcessLockAlive(stateDirInput, runId)) {
      throw new Error(`run ${runId} is already locked by a live process`);
    }
    try {
      unlinkSync(lockPath);
    } catch {}
    const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      writeSync(fd, Buffer.from(payload, "utf8"));
    } finally {
      closeSync(fd);
    }
  }
  return lockPath;
}

export function releaseRunProcessLock(stateDirInput: string | undefined, runId: string): void {
  const runLocksDir = ensureStateSubdir(stateDirInput, "locks", "runs");
  const safeId = Buffer.from(runId, "utf8").toString("hex");
  const lockPath = join(runLocksDir, `${safeId}.lock`);
  try {
    if (existsSync(lockPath)) {
      const raw = JSON.parse(readFileSync(lockPath, "utf8")) as BootProcessIdentity;
      if (raw.pid === process.pid && raw.processStartToken === PROCESS_START_TOKEN) {
        unlinkSync(lockPath);
      }
    }
  } catch {}
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
  return !isZombiePid(pid);
}

export function isRunProcessLockAlive(stateDirInput: string | undefined, runId: string): boolean {
  try {
    const runLocksDir = existingStateSubdir(stateDirInput, "locks", "runs");
    if (!runLocksDir) return false;
    const safeId = Buffer.from(runId, "utf8").toString("hex");
    const lockPath = join(runLocksDir, `${safeId}.lock`);
    if (!existsSync(lockPath)) return false;
    const st = lstatSync(lockPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const raw = JSON.parse(readFileSync(lockPath, "utf8")) as BootProcessIdentity;
    return isLockProcessRecordAlive(raw);
  } catch {
    return false;
  }
}
