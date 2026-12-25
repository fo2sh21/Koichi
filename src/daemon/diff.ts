import { spawn } from "node:child_process";
import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { scrubSecrets } from "../core/event-log.ts";
import { MAX_BLOB_BYTES } from "../core/state-dir.ts";
import { ERROR_CODES } from "../protocol/errors.ts";
import { DiffGetParams, DiffGetResult } from "../protocol/files.ts";
import { containedIn, isSecretPath, rootRealOf, verifyCanonicalExistingChain } from "../tools/contracts.ts";
import { isDotGitSegment } from "../tools/git/commit-screen.ts";
import { gitDriverOverrides } from "../tools/git/drivers.ts";
import { ensureEmptyHooksDir, hardenGitArgs } from "../tools/git/hardened.ts";
import { gitProbeEnv } from "../tools/git/repo-top.ts";
import { resolveExecutable } from "../tools/run_cmd/resolve-exe.ts";
import { toForwardSlash } from "../tools/search_common.ts";
import { parseGitDiff, parseNameStatus, type DiffFileValue } from "./diff-parse.ts";
import { diffTurnSource } from "./diff-turn.ts";
import { buildAddedFile } from "./diff-unified.ts";
import { jsonRpcError } from "./sessions/errors.ts";
import { requireSession, type SessionDeps } from "./sessions/turns.ts";

const GIT_TIMEOUT_MS = 15_000;
const MAX_GIT_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_HUNK_HEADER_CHARS = 1024;
const MAX_PATH_CHARS = 4096;

interface GitExecResult {
  exitCode: number | null;
  stdout: Buffer;
  truncated: boolean;
}

function runHardenedGit(
  gitBin: string,
  cwd: string,
  env: Record<string, string>,
  emptyHooksDir: string,
  driverOverrides: readonly string[] | undefined,
  args: readonly string[],
): Promise<GitExecResult> {
  const finalArgs =
    driverOverrides === undefined
      ? hardenGitArgs(args, emptyHooksDir)
      : hardenGitArgs(args, emptyHooksDir, driverOverrides);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(gitBin, finalArgs, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => {
        child.kill();
        reject(new Error(`git ${args[0] ?? "cmd"} timed out`));
      });
    }, GIT_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (truncated) return;
      const room = MAX_GIT_STDOUT_BYTES - bytes;
      if (room <= 0) {
        truncated = true;
        child.kill();
        return;
      }
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room));
        bytes = MAX_GIT_STDOUT_BYTES;
        truncated = true;
        child.kill();
      } else {
        chunks.push(chunk);
        bytes += chunk.length;
      }
    });
    child.stderr?.resume();
    child.on("error", (err) => finish(() => reject(err)));
    child.on("close", (code) => {
      finish(() => resolvePromise({ exitCode: code, stdout: Buffer.concat(chunks), truncated }));
    });
  });
}

function readBoundedTextBuffer(abs: string): Buffer | null {
  let lst;
  try {
    lst = lstatSync(abs);
  } catch {
    return null;
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink > 1 || lst.size > MAX_BLOB_BYTES) return null;
  let fd: number;
  try {
    fd = openSync(abs, "r");
  } catch {
    return null;
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.nlink > 1 || fst.size > MAX_BLOB_BYTES) return null;
    const size = fst.size;
    const want = Math.min(Math.max(size, 0), MAX_BLOB_BYTES + 1);
    const buf = Buffer.alloc(want);
    let off = 0;
    while (off < want) {
      const n = readSync(fd, buf, off, want - off, off);
      if (n <= 0) break;
      off += n;
    }
    if (off > MAX_BLOB_BYTES) return null;
    const got = buf.subarray(0, off);
    if (got.includes(0)) return null;
    return got;
  } finally {
    closeSync(fd);
  }
}

function isSafeRepoRelPath(rel: string, rootReal: string, stateDir: string): boolean {
  if (rel.length === 0 || rel.startsWith("/") || isAbsolute(rel)) return false;
  const normRel = toForwardSlash(rel);
  if (normRel.split("/").some((s) => s === "..")) return false;
  if (isDotGitSegment(normRel)) return false;
  const abs = resolve(rootReal, normRel);
  if (!containedIn(rootReal, abs)) return false;
  if (isSecretPath(abs, stateDir)) return false;
  const verified = verifyCanonicalExistingChain(rootReal, abs);
  if (!verified.ok) return false;
  if (isSecretPath(verified.canonicalTarget, stateDir)) return false;
  return true;
}

function filterGitDiffFiles(files: DiffFileValue[], rootReal: string, stateDir: string): DiffFileValue[] {
  return files.filter((file) => {
    if (!isSafeRepoRelPath(file.path, rootReal, stateDir)) return false;
    if (file.oldPath !== undefined && !isSafeRepoRelPath(file.oldPath, rootReal, stateDir)) return false;
    try {
      const lst = lstatSync(resolve(rootReal, file.path));
      if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink > 1) return false;
    } catch {}
    return true;
  });
}

async function runGitDiff(
  gitBin: string,
  rootReal: string,
  env: Record<string, string>,
  emptyHooksDir: string,
  overrides: readonly string[],
  stateDir: string,
  extraArgs: readonly string[],
): Promise<DiffFileValue[] | null> {
  const shared = ["diff", ...extraArgs, "--relative", "--no-ext-diff", "--no-textconv", "--no-color", "--find-renames"];
  const res = await runHardenedGit(gitBin, rootReal, env, emptyHooksDir, overrides, [...shared, "--src-prefix=a/", "--dst-prefix=b/", "-U3"]);
  if (res.exitCode !== 0 && !res.truncated) return null;
  let text = res.stdout.toString("utf8");
  if (res.truncated) {
    const lastBlock = text.lastIndexOf("\ndiff --git ");
    text = lastBlock >= 0 ? text.slice(0, lastBlock + 1) : "";
  }
  const files = parseGitDiff(text);
  if (res.truncated) {
    const names = await runHardenedGit(gitBin, rootReal, env, emptyHooksDir, overrides, [...shared, "--name-status", "-z"]);
    const shown = new Set(files.map((f) => f.path));
    files.push(...parseNameStatus(names.stdout.toString("utf8")).filter((f) => !shown.has(f.path)));
  }
  return filterGitDiffFiles(files, rootReal, stateDir);
}

async function collectUntrackedFiles(
  gitBin: string,
  rootReal: string,
  env: Record<string, string>,
  emptyHooksDir: string,
  overrides: readonly string[],
  stateDir: string,
): Promise<DiffFileValue[]> {
  const res = await runHardenedGit(gitBin, rootReal, env, emptyHooksDir, overrides, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  if (res.exitCode !== 0 && !res.truncated) return [];
  let raw = res.stdout.toString("utf8");
  if (res.truncated) {
    const lastNul = raw.lastIndexOf("\0");
    raw = lastNul >= 0 ? raw.slice(0, lastNul) : "";
  }
  const entries = raw.split("\0").filter((s) => s.length > 0);
  const out: DiffFileValue[] = [];
  for (const rawRel of entries) {
    const rel = toForwardSlash(rawRel);
    if (!isSafeRepoRelPath(rel, rootReal, stateDir)) continue;
    const buf = readBoundedTextBuffer(resolve(rootReal, rel));
    if (!buf) continue;
    out.push(buildAddedFile(rel, buf.toString("utf8")));
  }
  return out;
}

async function diffGitSource(
  rootReal: string,
  stateDir: string,
  source: "all" | "staged" | "unstaged" | "untracked",
): Promise<DiffFileValue[]> {
  const gitRes = resolveExecutable("git", { projectRoot: rootReal, env: process.env });
  if (gitRes.kind !== "file") return [];
  const gitBin = gitRes.path;
  const emptyHooksDir = ensureEmptyHooksDir(stateDir);
  const env = gitProbeEnv(rootReal, emptyHooksDir);

  const probe = await runHardenedGit(gitBin, rootReal, env, emptyHooksDir, undefined, [
    "rev-parse",
    "--is-inside-work-tree",
  ]);
  if (probe.exitCode !== 0 || probe.stdout.toString("utf8").trim() !== "true") return [];

  const overrides = await gitDriverOverrides(gitBin, rootReal, env, emptyHooksDir);

  if (source === "staged") {
    return (await runGitDiff(gitBin, rootReal, env, emptyHooksDir, overrides, stateDir, ["--cached"])) ?? [];
  }
  if (source === "unstaged") {
    return (await runGitDiff(gitBin, rootReal, env, emptyHooksDir, overrides, stateDir, [])) ?? [];
  }
  if (source === "untracked") {
    return collectUntrackedFiles(gitBin, rootReal, env, emptyHooksDir, overrides, stateDir);
  }

  const headProbe = await runHardenedGit(gitBin, rootReal, env, emptyHooksDir, overrides, [
    "rev-parse",
    "--verify",
    "HEAD",
  ]);
  const tracked: DiffFileValue[] = [];
  if (headProbe.exitCode === 0) {
    const headDiff = await runGitDiff(gitBin, rootReal, env, emptyHooksDir, overrides, stateDir, ["HEAD"]);
    if (headDiff) tracked.push(...headDiff);
  } else {
    const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    const initial = await runGitDiff(gitBin, rootReal, env, emptyHooksDir, overrides, stateDir, [emptyTree]);
    if (initial) tracked.push(...initial);
  }
  const untracked = await collectUntrackedFiles(gitBin, rootReal, env, emptyHooksDir, overrides, stateDir);
  const seen = new Set<string>();
  const deduped: DiffFileValue[] = [];
  for (const file of [...tracked, ...untracked]) {
    if (seen.has(file.path)) continue;
    seen.add(file.path);
    deduped.push(file);
  }
  return deduped;
}

function scrubStr(value: string): string {
  const scrubbed = scrubSecrets(value);
  return typeof scrubbed === "string" ? scrubbed : String(scrubbed ?? "");
}

function scrubDiffFiles(files: readonly DiffFileValue[]): DiffFileValue[] {
  return files.map((file) => ({
    path: scrubStr(file.path).slice(0, MAX_PATH_CHARS),
    status: file.status,
    ...(file.oldPath !== undefined ? { oldPath: scrubStr(file.oldPath).slice(0, MAX_PATH_CHARS) } : {}),
    added: file.added,
    removed: file.removed,
    hunks: file.hunks.map((hunk) => ({
      header: scrubStr(hunk.header).slice(0, MAX_HUNK_HEADER_CHARS),
      lines: hunk.lines.map((line) => ({
        op: line.op,
        text: scrubStr(line.text),
      })),
    })),
    ...(file.tooLarge ? { tooLarge: true as const } : {}),
  }));
}

export async function handleDiffGet(params: unknown, deps: SessionDeps): Promise<unknown> {
  let p;
  try {
    p = DiffGetParams.parse(params);
  } catch {
    throw jsonRpcError(ERROR_CODES.invalid_params, "invalid params for diff.get");
  }
  const session = requireSession(deps, p.sessionId);
  const rootReal = rootRealOf(session.projectRoot);
  if (!rootReal) {
    return DiffGetResult.parse({ sessionId: p.sessionId, files: [] });
  }
  const rawFiles =
    p.source === "turn"
      ? diffTurnSource(rootReal, deps, p.sessionId, p.turnId, { readBoundedTextBuffer, isSafeRepoRelPath })
      : await diffGitSource(rootReal, deps.stateDir, p.source);
  return DiffGetResult.parse({
    sessionId: p.sessionId,
    files: scrubDiffFiles(rawFiles),
  });
}
