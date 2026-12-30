import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { unscrubHomeDir } from "./home-path.ts";
import { realpath, withPathMemo } from "./path-memo.ts";
import { isCriticalDeniedPath } from "./path-policy.ts";

export type ResolveInRoot =
  | { status: "ok"; abs: string }
  | { status: "missing" }
  | { status: "escape" }
  | { status: "unreadable"; detail: string };

const DOS_DEVICE_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "clock$",
  "conin$",
  "conout$",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "com\u00b9",
  "com\u00b2",
  "com\u00b3",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
  "lpt\u00b9",
  "lpt\u00b2",
  "lpt\u00b3",
]);

const SHORT_NAME_8_3_RE = /~\d+(\.[^.]*)?$/;

export function sanitizePathInput(p: string): { ok: true; segments: string[] } | { ok: false; reason: string } {
  if (typeof p !== "string" || p.length === 0) {
    return { ok: false, reason: "path must be a non-empty string" };
  }
  if (/[\0-\x1f\x7f]/.test(p)) {
    return { ok: false, reason: "malformed path: control characters rejected" };
  }
  if (/^[/\\]{2}/.test(p) || /^[/\\]\?\?[/\\]/.test(p)) {
    return { ok: false, reason: "UNC and device namespace paths are rejected" };
  }
  let remainder = p;
  if (process.platform === "win32") {
    if (/^[a-zA-Z]:(?![/\\])/.test(p)) {
      return { ok: false, reason: "drive-relative paths are rejected" };
    }
    const driveMatch = /^[a-zA-Z]:(?=[/\\])/.exec(p);
    if (driveMatch) {
      remainder = p.slice(driveMatch[0].length);
    }
  }
  const rawSegments = remainder.split(/[/\\]/).filter((s) => s.length > 0);
  for (const seg of rawSegments) {
    if (process.platform === "win32" && seg.includes(":")) {
      return { ok: false, reason: "alternate data streams not allowed in paths" };
    }
    if (seg !== "." && seg !== "..") {
      if (seg.endsWith(".") || seg.endsWith(" ")) {
        return { ok: false, reason: `trailing dot or space rejected in path segment: ${seg}` };
      }
      // 8.3 short names pass the lexical gate on purpose: the walk below
      // expands existing short segments via realpath and rejects the rest.
      const dotIdx = seg.indexOf(".");
      const stemRaw = dotIdx >= 0 ? seg.slice(0, dotIdx) : seg;
      const stem = stemRaw.replace(/[ .]+$/g, "").toLowerCase();
      if (DOS_DEVICE_NAMES.has(stem)) {
        return { ok: false, reason: `reserved Windows device name rejected: ${seg}` };
      }
    }
  }
  return { ok: true, segments: rawSegments };
}

export function norm(s: string): string {
  const noDevicePrefix = s.replace(/^\\\\\?\\(UNC\\)?/, (_m, unc) => (unc ? "\\\\" : ""));
  const noDotPrefix = noDevicePrefix.replace(/^\\\\\.\\/, "");
  return process.platform === "win32" ? noDotPrefix.toLowerCase() : noDotPrefix;
}

export function hashCanonicalPath(abs: string): string {
  return createHash("sha256").update(norm(abs)).digest("hex");
}

export function containedIn(rootReal: string, targetReal: string): boolean {
  const r = norm(rootReal);
  const t = norm(targetReal);
  if (t === r) return true;
  return t.startsWith(r.endsWith(sep) ? r : r + sep);
}

export function rootRealOf(projectRoot: string): string | null {
  try {
    return realpath(projectRoot);
  } catch {
    return null;
  }
}

export function inExtraRoot(abs: string, roots: readonly string[] | undefined): boolean {
  if (!roots || roots.length === 0) return false;
  let target = abs;
  try {
    target = realpath(abs);
  } catch {
    target = abs;
  }
  return roots.some((root) => {
    const real = rootRealOf(root);
    return real !== null && containedIn(real, target);
  });
}

export function isFilesystemRootReal(p: string): boolean {
  return dirname(p) === p;
}

function nearestExistingParentReal(targetAbs: string): string | null {
  for (let cur = dirname(targetAbs); ; cur = dirname(cur)) {
    try {
      lstatSync(cur);
    } catch {
      if (dirname(cur) === cur) return null;
      continue;
    }
    try {
      return realpath(cur);
    } catch {
      return null;
    }
  }
}

function extractRelativeSegmentsForRoot(baseInput: string, baseReal: string, p: string): string[] | null {
  const inputResolved = resolve(baseInput);
  if (!isAbsolute(p)) {
    if (!containedIn(inputResolved, resolve(inputResolved, p))) return null;
    if (!containedIn(baseReal, resolve(baseReal, p))) return null;
    return p.split(/[/\\]/).filter((s) => s.length > 0);
  }
  const pSegs = p.replace(/^\\\\\?\\(UNC\\)?/, (_m, unc) => (unc ? "\\\\" : "")).split(/[/\\]/).filter((s) => s.length > 0);
  const tryPrefix = (prefixPath: string, segs: string[] = pSegs): string[] | null => {
    // POSIX segments lose the leading "/"; rejoined bare they resolve against the cwd.
    const joined = process.platform === "win32" ? segs.join(sep) : sep + segs.join(sep);
    if (!containedIn(prefixPath, resolve(joined))) return null;
    const baseSegs = prefixPath
      .replace(/^\\\\\?\\(UNC\\)?/, (_m, unc) => (unc ? "\\\\" : ""))
      .split(/[/\\]/)
      .filter((s) => s.length > 0);
    if (segs.length < baseSegs.length) return null;
    for (let i = 0; i < baseSegs.length; i++) {
      if (norm(segs[i]) !== norm(baseSegs[i])) return null;
    }
    return segs.slice(baseSegs.length);
  };
  const direct = tryPrefix(baseReal) ?? tryPrefix(inputResolved);
  if (direct) return direct;
  // Absolute 8.3 short-name path: no lexical prefix matches the expanded
  // root. Expand the longest existing ancestor and reattach the untouched
  // tail so the walk expands existing short segments and rejects the rest.
  if (process.platform === "win32" && /^[a-zA-Z]:$/.test(pSegs[0] ?? "") && pSegs.some((s) => SHORT_NAME_8_3_RE.test(s))) {
    for (let end = pSegs.length; end > 0; end--) {
      const ancestor = pSegs.slice(0, end).join(sep);
      try {
        if (lstatSync(ancestor).isSymbolicLink()) return null;
      } catch {
        continue;
      }
      let realAncestor: string;
      try {
        realAncestor = realpath(ancestor);
      } catch {
        return null;
      }
      const realSegs = realAncestor.split(/[/\\]/).filter((s) => s.length > 0);
      const ancestorRel = tryPrefix(baseReal, realSegs) ?? tryPrefix(inputResolved, realSegs);
      if (!ancestorRel) return null;
      return [...ancestorRel, ...pSegs.slice(end)];
    }
  }
  return null;
}

// A path that is its own realpath holds no link, alias or case difference, so the walk has nothing to find in it.
function isOwnRealpath(rootReal: string, relSegments: readonly string[]): string | null {
  if (relSegments.length === 0) return null;
  if (relSegments.some((seg) => seg === "." || seg === ".." || SHORT_NAME_8_3_RE.test(seg))) return null;
  const target = join(rootReal, ...relSegments);
  try {
    return realpath(target) === target ? target : null;
  } catch {
    return null;
  }
}

function walkRelativeSegmentsInRoot(
  rootReal: string,
  relSegments: readonly string[],
): { ok: true; canonicalTarget: string; existed: boolean } | { ok: false; status: "escape" | "unreadable"; reason: string } {
  const direct = isOwnRealpath(rootReal, relSegments);
  if (direct !== null) return { ok: true, canonicalTarget: direct, existed: true };
  let cur = rootReal;
  for (let i = 0; i < relSegments.length; i++) {
    const seg = relSegments[i];
    if (seg === ".") continue;
    if (seg === "..") {
      if (norm(cur) === norm(rootReal)) {
        return { ok: false, status: "escape", reason: "path escapes allowed root" };
      }
      const parent = dirname(cur);
      if (!containedIn(rootReal, parent)) {
        return { ok: false, status: "escape", reason: "path escapes allowed root" };
      }
      cur = parent;
      continue;
    }
    const next = join(cur, seg);
    let lst;
    try {
      lst = lstatSync(next);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        const tail = relSegments.slice(i);
        for (const tSeg of tail) {
          if (tSeg === "." || tSeg === "..") {
            return { ok: false, status: "escape", reason: "dot segment after missing ancestor rejected" };
          }
          if (SHORT_NAME_8_3_RE.test(tSeg)) {
            return { ok: false, status: "unreadable", reason: `8.3 short-name segment rejected: ${tSeg}` };
          }
        }
        return { ok: true, canonicalTarget: join(cur, ...tail), existed: false };
      }
      return { ok: false, status: "unreadable", reason: `unreadable segment: ${seg}` };
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, status: "escape", reason: `symlink segment rejected: ${seg}` };
    }
    let realNext: string;
    try {
      realNext = realpath(next);
    } catch {
      return { ok: false, status: "unreadable", reason: `realpath failed on segment: ${seg}` };
    }
    if (!containedIn(rootReal, realNext)) {
      return { ok: false, status: "escape", reason: `path escapes allowed root at segment: ${seg}` };
    }
    const realBase = realNext.split(/[/\\]/).pop() ?? "";
    const sameBase =
      process.platform === "win32" ? realBase.toLowerCase() === seg.toLowerCase() : realBase === seg;
    // An existing 8.3 short segment keeps its expanded long target so every
    // later policy check runs on the real location.
    const expandedShort =
      process.platform === "win32" && SHORT_NAME_8_3_RE.test(seg) && !SHORT_NAME_8_3_RE.test(realBase);
    if ((!sameBase && !expandedShort) || SHORT_NAME_8_3_RE.test(realBase)) {
      return { ok: false, status: "unreadable", reason: `8.3 alias or non-canonical segment rejected: ${seg} -> ${realBase}` };
    }
    if (i < relSegments.length - 1 && !lst.isDirectory()) {
      return { ok: false, status: "unreadable", reason: `not a directory: ${seg}` };
    }
    cur = realNext;
  }
  return { ok: true, canonicalTarget: cur, existed: true };
}

export function verifyCanonicalExistingChain(rootReal: string, targetLexical: string): { ok: true; canonicalTarget: string; existed: boolean } | { ok: false; reason: string } {
  const relSegments = extractRelativeSegmentsForRoot(rootReal, rootReal, targetLexical);
  if (!relSegments) {
    return { ok: false, reason: "path escapes allowed root" };
  }
  const res = walkRelativeSegmentsInRoot(rootReal, relSegments);
  if (!res.ok) return { ok: false, reason: res.reason };
  return { ok: true, canonicalTarget: res.canonicalTarget, existed: res.existed };
}

function expandExistingAncestor(targetAbs: string): string {
  for (let cur = targetAbs; ; cur = dirname(cur)) {
    try {
      lstatSync(cur);
      return realpath(cur) + targetAbs.slice(cur.length);
    } catch {
      if (dirname(cur) === cur) return targetAbs;
    }
  }
}

export function verifyRestorePathChain(
  allRootReals: readonly string[],
  targetAbs: string,
): { ok: true; canonicalTarget: string; existed: boolean } | { ok: false; reason: string } {
  const matchedRoot = allRootReals.find((r) => containedIn(r, targetAbs));
  if (matchedRoot) return verifyCanonicalExistingChain(matchedRoot, targetAbs);
  if (!isAbsolute(targetAbs)) return { ok: false, reason: "path is not absolute" };
  const lexicalAbs = resolve(targetAbs);
  const fsRootInput = parse(lexicalAbs).root;
  if (!fsRootInput) return { ok: false, reason: "path escapes allowed root" };
  const fsRootReal = rootRealOf(fsRootInput) ?? fsRootInput;
  const relSegments = extractRelativeSegmentsForRoot(fsRootInput, fsRootReal, lexicalAbs);
  if (!relSegments) return { ok: false, reason: "path escapes allowed root" };
  const walked = walkRelativeSegmentsInRoot(fsRootReal, relSegments);
  if (!walked.ok) return { ok: false, reason: walked.reason };
  const comparedTarget = process.platform === "win32" ? expandExistingAncestor(lexicalAbs) : lexicalAbs;
  if (hashCanonicalPath(walked.canonicalTarget) !== hashCanonicalPath(comparedTarget)) {
    return { ok: false, reason: "canonical target changed" };
  }
  return { ok: true, canonicalTarget: walked.canonicalTarget, existed: walked.existed };
}

// Answers where the path points, never what it is: callers must still stat the result.
export function resolveInRoot(projectRoot: string, p: string): ResolveInRoot {
  if (!isAbsolute(projectRoot)) return { status: "unreadable", detail: "project root must be absolute" };
  p = unscrubHomeDir(p);
  const sanitized = sanitizePathInput(p);
  if (!sanitized.ok) return { status: "unreadable", detail: sanitized.reason };
  const rootReal = rootRealOf(projectRoot);
  if (!rootReal) return { status: "unreadable", detail: "project root unreachable" };
  const relSegments = extractRelativeSegmentsForRoot(projectRoot, rootReal, p);
  if (!relSegments) return { status: "escape" };
  const walked = walkRelativeSegmentsInRoot(rootReal, relSegments);
  if (!walked.ok) {
    if (walked.status === "escape") return { status: "escape" };
    return { status: "unreadable", detail: walked.reason };
  }
  if (!walked.existed) return { status: "missing" };
  return { status: "ok", abs: walked.canonicalTarget };
}

function resolveAutoOutside(
  p: string,
): { status: "ok"; abs: string; inProjectRoot: boolean; matchedRootReal: string; existed: boolean; autoRoot: string } | { status: "missing"; candidateAbs: string; inProjectRoot: boolean; matchedRootReal: string; autoRoot: string } | { status: "escape" } | { status: "unreadable"; detail: string } {
  if (!isAbsolute(p)) return { status: "escape" };
  const lexicalAbs = resolve(p);
  const fsRootInput = parse(lexicalAbs).root;
  if (!fsRootInput) return { status: "escape" };
  const fsRootReal = rootRealOf(fsRootInput) ?? fsRootInput;
  const relSegments = extractRelativeSegmentsForRoot(fsRootInput, fsRootReal, p);
  if (!relSegments) return { status: "escape" };
  const walked = walkRelativeSegmentsInRoot(fsRootReal, relSegments);
  if (!walked.ok) {
    if (walked.status === "escape") return { status: "escape" };
    return { status: "unreadable", detail: walked.reason };
  }
  if (isCriticalDeniedPath(walked.canonicalTarget)) {
    return { status: "unreadable", detail: `critical OS/user path denied: ${p}` };
  }
  const parentReal = nearestExistingParentReal(walked.canonicalTarget);
  if (!parentReal) return { status: "escape" };
  if (walked.existed) {
    return {
      status: "ok",
      abs: walked.canonicalTarget,
      inProjectRoot: false,
      matchedRootReal: parentReal,
      existed: true,
      autoRoot: parentReal,
    };
  }
  return {
    status: "missing",
    candidateAbs: walked.canonicalTarget,
    inProjectRoot: false,
    matchedRootReal: parentReal,
    autoRoot: parentReal,
  };
}

export function resolveInAllowedRoots(...args: Parameters<typeof resolveAllowed>): ReturnType<typeof resolveAllowed> {
  return withPathMemo(() => resolveAllowed(...args));
}

// Looking the target up first answers for the root as well when the whole path is canonical.
function primeRoot(projectRoot: string, p: string): void {
  if (!isAbsolute(p) && resolve(projectRoot) === projectRoot) isOwnRealpath(projectRoot, p.split(/[/\\]/).filter((s) => s.length > 0));
}

function resolveAllowed(
  projectRoot: string,
  allowedRoots: readonly string[],
  p: string,
  opts?: { autoTier?: boolean },
): { status: "ok"; abs: string; inProjectRoot: boolean; matchedRootReal: string; existed: boolean; autoRoot?: string } | { status: "missing"; candidateAbs: string; inProjectRoot: boolean; matchedRootReal: string; autoRoot?: string } | { status: "escape" } | { status: "unreadable"; detail: string } {
  if (!isAbsolute(projectRoot)) return { status: "unreadable", detail: "project root must be absolute" };
  p = unscrubHomeDir(p);
  const sanitized = sanitizePathInput(p);
  if (!sanitized.ok) return { status: "unreadable", detail: sanitized.reason };
  primeRoot(projectRoot, p);
  const rootReal = rootRealOf(projectRoot);
  if (!rootReal) return { status: "unreadable", detail: "project root unreachable" };

  const tryAgainstRoot = (baseInput: string, baseReal: string, isPrimary: boolean) => {
    const relSegments = extractRelativeSegmentsForRoot(baseInput, baseReal, p);
    if (!relSegments) return null;
    const walked = walkRelativeSegmentsInRoot(baseReal, relSegments);
    if (!walked.ok) {
      return { status: "error" as const, errStatus: walked.status, err: walked.reason };
    }
    if (isCriticalDeniedPath(walked.canonicalTarget)) {
      return { status: "error" as const, errStatus: "unreadable" as const, err: `critical OS/user path denied: ${p}` };
    }
    if (walked.existed) {
      return {
        status: "ok" as const,
        abs: walked.canonicalTarget,
        inProjectRoot: isPrimary,
        matchedRootReal: baseReal,
        existed: true,
      };
    }
    return {
      status: "missing" as const,
      candidateAbs: walked.canonicalTarget,
      inProjectRoot: isPrimary,
      matchedRootReal: baseReal,
    };
  };

  const primaryRes = tryAgainstRoot(projectRoot, rootReal, true);
  if (primaryRes) {
    if (primaryRes.status === "error") {
      if (primaryRes.errStatus === "escape") return { status: "escape" };
      return { status: "unreadable", detail: primaryRes.err };
    }
    return primaryRes;
  }

  if (isAbsolute(p)) {
    for (const ar of allowedRoots) {
      if (!isAbsolute(ar)) continue;
      const arReal = rootRealOf(ar);
      if (!arReal) continue;
      const res = tryAgainstRoot(ar, arReal, containedIn(rootReal, arReal));
      if (res) {
        if (res.status === "error") {
          if (res.errStatus === "escape") return { status: "escape" };
          return { status: "unreadable", detail: res.err };
        }
        return res;
      }
    }
    if (opts?.autoTier === true) {
      return resolveAutoOutside(p);
    }
  }

  return { status: "escape" };
}

export function statRegular(abs: string): { size: number; mtimeMs: number; nlink: number } | null {
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) return null;
    return { size: st.size, mtimeMs: st.mtimeMs, nlink: st.nlink };
  } catch {
    return null;
  }
}
