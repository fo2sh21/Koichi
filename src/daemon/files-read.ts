import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { scrubSecrets } from "../core/event-log.ts";
import { ERROR_CODES } from "../protocol/errors.ts";
import { FilesCompleteParams, FilesListParams, FilesReadParams } from "../protocol/files.ts";
import { containedIn, isSecretPath, rootRealOf } from "../tools/contracts.ts";
import { checkListDirPath } from "../tools/list_dir.ts";
import { checkReadPath } from "../tools/read_file.ts";
import { isLinkLike, isSkippedDirName, matchesGlob, relativeForward } from "../tools/search_common.ts";
import { METHOD_NOT_FOUND, type ConnectionContext } from "./connection.ts";
import type { DispatcherOptions } from "./dispatch.ts";
import { hashFileSync } from "../tools/read-set.ts";
import { recordClientRead } from "./client-reads.ts";
import { jsonRpcError } from "./sessions/errors.ts";
import { requireSession, type SessionDeps } from "./sessions/turns.ts";

const MAX_READ_BYTES = 1048576;
const BINARY_HEAD_BYTES = 8192;
const MAX_LIST_ENTRIES = 5000;
const DEFAULT_COMPLETE_LIMIT = 50;

function parseOrInvalid<T>(value: unknown, parse: (raw: unknown) => T, method: string): T {
  try {
    return parse(value);
  } catch {
    throw jsonRpcError(ERROR_CODES.invalid_params, `invalid params for ${method}`);
  }
}

function mapCheckReason(reason: string): never {
  if (reason.startsWith("path not found")) throw jsonRpcError(ERROR_CODES.not_found, reason);
  if (reason.startsWith("path is a directory") || reason.startsWith("list path is not a directory")) {
    throw jsonRpcError(ERROR_CODES.invalid_params, reason);
  }
  throw jsonRpcError(ERROR_CODES.forbidden_scope, reason);
}

function baseRealOf(projectRoot: string, abs: string, matchedRootReal: string): string {
  const rootReal = rootRealOf(projectRoot) ?? projectRoot;
  return containedIn(rootReal, abs) ? rootReal : matchedRootReal;
}

function walkProjectDir(
  abs: string,
  baseReal: string,
  glob: string | undefined,
  stateDir: string,
): Array<{ path: string; kind: "file" | "dir" }> {
  const out: Array<{ path: string; kind: "file" | "dir" }> = [];
  const stack: string[] = [abs];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      if (out.length >= MAX_LIST_ENTRIES) break;
      const full = join(dir, name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      if (isLinkLike(full, lst)) continue;
      if (lst.isDirectory()) {
        if (isSkippedDirName(name)) continue;
        if (isSecretPath(full, stateDir)) continue;
        const rel = relativeForward(full, baseReal);
        if (glob === undefined || matchesGlob(rel, glob)) out.push({ path: rel, kind: "dir" });
        stack.push(full);
      } else if (lst.isFile()) {
        if (isSecretPath(full, stateDir)) continue;
        const rel = relativeForward(full, baseReal);
        if (glob !== undefined && !matchesGlob(rel, glob)) continue;
        out.push({ path: rel, kind: "file" });
      }
    }
    if (out.length >= MAX_LIST_ENTRIES) break;
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out.slice(0, MAX_LIST_ENTRIES);
}

function readBoundedText(abs: string, rel: string): { content: string; truncated: boolean } {
  const fd = openSync(abs, "r");
  try {
    const size = fstatSync(fd).size;
    const want = Math.min(Math.max(size, 0), MAX_READ_BYTES + 1);
    const buf = Buffer.alloc(want);
    let off = 0;
    while (off < want) {
      const n = readSync(fd, buf, off, want - off, off);
      if (n <= 0) break;
      off += n;
    }
    const got = buf.subarray(0, off);
    if (got.subarray(0, Math.min(off, BINARY_HEAD_BYTES)).includes(0)) {
      throw jsonRpcError(ERROR_CODES.invalid_params, `binary file refused: ${rel}`);
    }
    if (off > MAX_READ_BYTES) return { content: got.subarray(0, MAX_READ_BYTES).toString("utf8"), truncated: true };
    return { content: got.toString("utf8"), truncated: false };
  } finally {
    closeSync(fd);
  }
}

function handleList(params: unknown, deps: SessionDeps): unknown {
  const p = parseOrInvalid(params, (raw) => FilesListParams.parse(raw), "files.list");
  const session = requireSession(deps, p.sessionId);
  const rawPath = p.path ?? ".";
  const asFile = checkReadPath({ path: rawPath }, session.projectRoot, { stateDir: deps.stateDir });
  if (!("reason" in asFile)) {
    throw jsonRpcError(ERROR_CODES.invalid_params, `list path is not a directory: ${rawPath}`);
  }
  if (!asFile.reason.startsWith("path not found") && !asFile.reason.startsWith("path is a directory")) {
    mapCheckReason(asFile.reason);
  }
  const checked = checkListDirPath(
    { path: p.path ?? ".", ...(p.glob !== undefined ? { glob: p.glob } : {}) },
    session.projectRoot,
    { stateDir: deps.stateDir },
  );
  if ("reason" in checked) mapCheckReason(checked.reason);
  const files = walkProjectDir(checked.abs, baseRealOf(session.projectRoot, checked.abs, checked.matchedRootReal), p.glob, deps.stateDir);
  return { sessionId: p.sessionId, files };
}

function handleRead(params: unknown, ctx: ConnectionContext, deps: SessionDeps): unknown {
  const p = parseOrInvalid(params, (raw) => FilesReadParams.parse(raw), "files.read");
  const session = requireSession(deps, p.sessionId);
  const checked = checkReadPath({ path: p.path }, session.projectRoot, { stateDir: deps.stateDir });
  if ("reason" in checked) mapCheckReason(checked.reason);
  const read = readBoundedText(checked.abs, p.path);
  if (!read.truncated && p.range === undefined) {
    const hash = hashFileSync(checked.abs);
    if (hash !== null) recordClientRead(deps.db, session.sessionId, ctx, checked.abs, hash);
  }
  const scrubbed = scrubSecrets(read.content);
  if (typeof scrubbed !== "string") throw jsonRpcError(ERROR_CODES.internal_error, "scrub failed");
  let content = scrubbed;
  if (p.range) {
    if (p.range.start > p.range.end) {
      throw jsonRpcError(ERROR_CODES.invalid_params, `invalid range [${p.range.start}, ${p.range.end})`);
    }
    content = scrubbed.split("\n").slice(p.range.start, p.range.end).join("\n");
  }
  return { sessionId: p.sessionId, path: p.path, content, ...(read.truncated ? { truncated: true } : {}) };
}

function handleComplete(params: unknown, deps: SessionDeps): unknown {
  const p = parseOrInvalid(params, (raw) => FilesCompleteParams.parse(raw), "files.complete");
  const session = requireSession(deps, p.sessionId);
  const limit = p.limit ?? DEFAULT_COMPLETE_LIMIT;
  const raw = p.prefix.replace(/\\/g, "/");
  const slash = raw.lastIndexOf("/");
  const dirPart = slash < 0 ? "." : raw.slice(0, slash) || ".";
  const base = slash < 0 ? raw : raw.slice(slash + 1);
  const checked = checkListDirPath({ path: dirPart }, session.projectRoot, { stateDir: deps.stateDir });
  if ("reason" in checked) {
    if (checked.reason.startsWith("path not found") || checked.reason.startsWith("list path is not a directory")) {
      return { sessionId: p.sessionId, prefix: p.prefix, completions: [] };
    }
    mapCheckReason(checked.reason);
  }
  const baseReal = baseRealOf(session.projectRoot, checked.abs, checked.matchedRootReal);
  let names: string[];
  try {
    names = readdirSync(checked.abs).sort();
  } catch {
    return { sessionId: p.sessionId, prefix: p.prefix, completions: [] };
  }
  const completions: string[] = [];
  for (const name of names) {
    if (!name.startsWith(base)) continue;
    const full = join(checked.abs, name);
    let lst;
    try {
      lst = lstatSync(full);
    } catch {
      continue;
    }
    if (isLinkLike(full, lst)) continue;
    const isDir = lst.isDirectory();
    if (isDir && isSkippedDirName(name)) continue;
    if (isSecretPath(full, deps.stateDir)) continue;
    if (!isDir && !lst.isFile()) continue;
    const rel = relativeForward(full, baseReal);
    const scrubbed = scrubSecrets(isDir ? `${rel}/` : rel);
    if (typeof scrubbed !== "string") throw jsonRpcError(ERROR_CODES.internal_error, "scrub failed");
    completions.push(scrubbed);
    if (completions.length >= limit) break;
  }
  return { sessionId: p.sessionId, prefix: p.prefix, completions };
}

export async function handleFilesRead(method: string, params: unknown, ctx: ConnectionContext, deps: SessionDeps, _opts: DispatcherOptions): Promise<unknown> {
  if (method === "files.list") return handleList(params, deps);
  if (method === "files.read") return handleRead(params, ctx, deps);
  if (method === "files.complete") return handleComplete(params, deps);
  throw Object.assign(new Error(`method not implemented: ${method}`), { code: METHOD_NOT_FOUND });
}
