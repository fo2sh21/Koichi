import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { containedIn } from "../../tools/paths.ts";
import { matchesSelfConfigPathSuffix } from "../../tools/path-policy.ts";
import { snapshotScope, type SnapshotScope } from "./scope.ts";

const NUL = String.fromCharCode(0);
const CR = String.fromCharCode(13);
const LF = String.fromCharCode(10);

export function isCaseInsensitiveRoot(rootReal: string): boolean {
  const base = lstatSync(rootReal);
  const flipped = rootReal.replace(/[A-Za-z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
  if (flipped === rootReal) return false;
  try {
    const other = lstatSync(flipped);
    return other.dev === base.dev && other.ino === base.ino;
  } catch {
    return false;
  }
}

export function checkOpPath(
  rootReal: string,
  rel: string,
  opts: { stateDir: string; harnessRoot?: string; scope?: SnapshotScope },
): string {
  const fail = (reason: string): never => {
    throw new Error(`invalid restore path ${JSON.stringify(rel)}: ${reason}`);
  };
  if (typeof rel !== "string" || rel.length === 0) fail("empty path");
  if (rel.includes("\\") || rel.includes(NUL) || rel.includes(CR) || rel.includes(LF)) {
    fail("rejected character");
  }
  if (/^[a-zA-Z]:/.test(rel)) fail("drive letter");
  if (isAbsolute(rel)) fail("absolute path");
  const segs = rel.split("/");
  for (const s of segs) {
    if (s === "" || s === "." || s === "..") fail("rejected segment");
  }
  const abs = join(rootReal, ...segs);
  if (!containedIn(rootReal, abs)) fail("outside root");
  let rootResolved: string;
  try {
    rootResolved = realpathSync(rootReal);
  } catch {
    fail("unreachable root");
  }
  let curLex = rootReal;
  for (let i = 0; i < segs.length - 1; i++) {
    const nextLex = join(curLex, segs[i]);
    let lst;
    try {
      lst = lstatSync(nextLex);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") break;
      fail("unreadable parent");
    }
    if (lst!.isSymbolicLink()) fail(`symlink in parent: ${segs[i]}`);
    if (!lst!.isDirectory()) fail(`parent is not a folder: ${segs[i]}`);
    let realNext: string;
    try {
      realNext = realpathSync(nextLex);
    } catch {
      fail("unreadable parent");
    }
    const expected = join(rootResolved!, ...segs.slice(0, i + 1));
    const same =
      process.platform === "win32"
        ? realNext!.toLowerCase() === expected.toLowerCase()
        : realNext! === expected;
    if (!same) fail(`link in parent: ${segs[i]}`);
    if (!containedIn(rootResolved!, realNext!)) fail("parent escapes root");
    curLex = nextLex;
  }
  let leaf: ReturnType<typeof lstatSync> | null = null;
  try {
    leaf = lstatSync(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") fail("unreadable leaf");
  }
  if (leaf) {
    if (leaf.isSymbolicLink()) fail("leaf is a symlink");
    if (leaf.isDirectory()) fail("leaf is a folder");
    if (leaf.nlink > 1) fail("leaf is hard-linked");
    if (!leaf.isFile()) fail("leaf is not a file");
  }
  const scope = opts.scope ?? snapshotScope(rootReal, opts.stateDir, opts.harnessRoot);
  if (scope.isFloor(abs) || matchesSelfConfigPathSuffix(abs)) fail("fixed floor path");
  return abs;
}
