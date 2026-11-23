import { isAbsolute, resolve as resolvePath } from "node:path";
import {
  containedIn,
  isCriticalDeniedPath,
  isDotGitWritePath,
  isSecretPath,
  isSelfConfigWritePath,
  resolveInAllowedRoots,
  rootRealOf,
} from "./contracts.ts";

export interface GhFileOperands {
  reads: string[];
  writes: string[];
}

const READ_FILE_FLAGS = new Set(["--body-file", "--env-file", "--input", "--notes-file"]);

const BASE_VALUE_FLAGS = new Set([
  "-X",
  "--method",
  "-R",
  "--repo",
  "-f",
  "-F",
  "--field",
  "--raw-field",
  "--input",
  "-H",
  "--header",
  "--hostname",
  "-q",
  "--jq",
  "-t",
  "--template",
]);

const EXTRA_VALUE_FLAGS = new Set([
  "--body-file",
  "--env-file",
  "--notes-file",
  "--dir",
  "--output",
  "--title",
  "--body",
  "--desc",
  "--notes",
  "--target",
  "--discussion-category",
  "--label",
  "-D",
  "-O",
  "-d",
  "-n",
  "-p",
]);

function splitLongFlag(token: string): { flag: string; value: string } | null {
  if (!token.startsWith("--")) return null;
  const eq = token.indexOf("=");
  if (eq < 0) return null;
  return { flag: token.slice(0, eq), value: token.slice(eq + 1) };
}

function collectFlagOperands(argList: readonly string[], sub1: string | undefined, sub2: string | undefined): GhFileOperands {
  const reads: string[] = [];
  const writes: string[] = [];
  const isSecretSet = sub1 === "secret" && sub2 === "set";
  const isIssueCreate = (sub1 === "issue" || sub1 === "pr") && sub2 === "create";
  const isApi = sub1 === "api";
  const isReleaseDownload = sub1 === "release" && sub2 === "download";
  const isRunDownload = sub1 === "run" && sub2 === "download";
  for (let i = 0; i < argList.length; i++) {
    const tok = argList[i]!;
    if (tok === "--") break;
    const split = splitLongFlag(tok);
    if (split !== null) {
      if (READ_FILE_FLAGS.has(split.flag)) reads.push(split.value);
      else if (split.flag === "--field" || split.flag === "--raw-field") {
        const at = split.value.lastIndexOf("@");
        if (at >= 0) reads.push(split.value.slice(at + 1));
      } else if ((split.flag === "--dir" || split.flag === "-D") && (isReleaseDownload || isRunDownload)) {
        writes.push(split.value);
      } else if (split.flag === "--output" && isReleaseDownload) {
        writes.push(split.value);
      }
      continue;
    }
    if (!tok.startsWith("-") || tok === "-") continue;
    if (READ_FILE_FLAGS.has(tok)) {
      const next = argList[i + 1];
      if (next !== undefined) {
        reads.push(next);
        i += 1;
      }
      continue;
    }
    if (tok === "-f" || tok === "-F") {
      const next = argList[i + 1];
      if (next === undefined) continue;
      if (isSecretSet && tok === "-f") {
        reads.push(next);
        i += 1;
      } else if (isIssueCreate && tok === "-F") {
        reads.push(next);
        i += 1;
      } else if (isApi) {
        const at = next.lastIndexOf("@");
        if (at >= 0) reads.push(next.slice(at + 1));
        i += 1;
      }
      continue;
    }
    if (tok === "--field" || tok === "--raw-field") {
      const next = argList[i + 1];
      if (next === undefined) continue;
      if (isApi) {
        const at = next.lastIndexOf("@");
        if (at >= 0) reads.push(next.slice(at + 1));
      }
      i += 1;
      continue;
    }
    if ((tok === "-D" || tok === "--dir") && (isReleaseDownload || isRunDownload)) {
      const next = argList[i + 1];
      if (next !== undefined) {
        writes.push(next);
        i += 1;
      }
      continue;
    }
    if ((tok === "-O" || tok === "--output") && isReleaseDownload) {
      const next = argList[i + 1];
      if (next !== undefined) {
        writes.push(next);
        i += 1;
      }
      continue;
    }
    if ((isReleaseDownload || isRunDownload) && tok.length > 2 && (tok.startsWith("-D") || tok.startsWith("-O"))) {
      writes.push(tok.slice(2));
      continue;
    }
    if (isSecretSet && tok.length > 2 && tok.startsWith("-f")) {
      reads.push(tok.slice(2));
      continue;
    }
    if (isIssueCreate && tok.length > 2 && tok.startsWith("-F")) {
      reads.push(tok.slice(2));
      continue;
    }
    if (isApi && tok.length > 2 && (tok.startsWith("-f") || tok.startsWith("-F"))) {
      const rest = tok.slice(2);
      const at = rest.lastIndexOf("@");
      if (at >= 0) reads.push(rest.slice(at + 1));
    }
  }
  return { reads, writes };
}

function collectPositionals(argList: readonly string[], extraSkip: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const skip = new Set([...BASE_VALUE_FLAGS, ...extraSkip]);
  for (let i = 0; i < argList.length; i++) {
    const tok = argList[i]!;
    if (tok === "--") {
      out.push(...argList.slice(i + 1));
      break;
    }
    if (tok.startsWith("-") && tok !== "-") {
      if (splitLongFlag(tok) !== null) continue;
      if (skip.has(tok)) i += 1;
      continue;
    }
    out.push(tok);
  }
  return out;
}

export function collectGhFileOperands(argList: readonly string[]): GhFileOperands {
  const rough = collectPositionals(argList, READ_FILE_FLAGS);
  const sub1 = rough.length > 0 && !rough[0]!.startsWith("-") ? rough[0] : undefined;
  const sub2 = rough.length > 1 ? rough[1] : undefined;
  const { reads: flagReads, writes: flagWrites } = collectFlagOperands(argList, sub1, sub2);
  const reads = [...flagReads];
  const writes = [...flagWrites];
  if (sub1 === "gist" && sub2 === "create") {
    const positionals = collectPositionals(argList, new Set([...READ_FILE_FLAGS, "--desc", "-d", "--filename"]));
    reads.push(...positionals.slice(2));
  } else if (sub1 === "release" && (sub2 === "upload" || sub2 === "create")) {
    const positionals = collectPositionals(
      argList,
      new Set([...READ_FILE_FLAGS, "--title", "--notes", "--target", "--discussion-category"]),
    );
    reads.push(...positionals.slice(2));
  } else if (sub1 === "repo" && sub2 === "clone") {
    const positionals = collectPositionals(argList, READ_FILE_FLAGS);
    const dest = positionals[3];
    if (dest !== undefined) writes.push(dest);
  } else if (sub1 === "gist" && sub2 === "clone") {
    const positionals = collectPositionals(argList, READ_FILE_FLAGS);
    const dest = positionals[3];
    if (dest !== undefined) writes.push(dest);
  }
  return { reads, writes };
}

export function isGhSelfConfigWriteTarget(op: string, cwdAbs: string, harnessRoot?: string): boolean {
  if (op === "-" || op.length === 0) return false;
  const joined = isAbsolute(op) ? op : resolvePath(cwdAbs, op);
  return isDotGitWritePath(joined) || isSelfConfigWritePath(joined, harnessRoot);
}

export function screenGhOperands(
  operands: readonly string[],
  cwdAbs: string,
  projectRoot: string,
  allowedRoots: readonly string[],
  stateDir?: string,
  harnessRoot?: string,
  autoTier?: boolean,
): string | null {
  for (const op of operands) {
    if (op === "-" || op.length === 0) continue;
    const joined = isAbsolute(op) ? op : resolvePath(cwdAbs, op);
    if (isCriticalDeniedPath(joined)) return `critical OS/user path denied: ${op}`;
    if (isSecretPath(joined, stateDir)) return `secret file refused: ${op}`;
    if (isGhSelfConfigWriteTarget(op, cwdAbs, harnessRoot)) return `gh operand targets a protected path: ${op}`;
    const r = resolveInAllowedRoots(projectRoot, allowedRoots, joined, autoTier === true ? { autoTier: true } : undefined);
    if (r.status === "unreadable" && r.detail.includes("critical")) return `critical OS/user path denied: ${op}`;
  }
  return null;
}

export function ghOutsideWrite(
  argList: readonly string[],
  cwdAbs: string,
  projectRoot: string,
  allowedRoots: readonly string[],
): boolean {
  try {
    const { writes } = collectGhFileOperands(argList);
    if (writes.length === 0) return false;
    const rootReal = rootRealOf(projectRoot);
    for (const op of writes) {
      if (op === "-" || op.length === 0) continue;
      const joined = isAbsolute(op) ? op : resolvePath(cwdAbs, op);
      const r = resolveInAllowedRoots(projectRoot, allowedRoots, joined);
      if (r.status === "escape") return true;
      if (r.status === "ok" || r.status === "missing") {
        if (!r.inProjectRoot) return true;
        if (rootReal && !containedIn(rootReal, r.status === "ok" ? r.abs : r.candidateAbs)) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}
