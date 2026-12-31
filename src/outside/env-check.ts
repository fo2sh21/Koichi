import { statSync } from "node:fs";
import { dirname, isAbsolute, parse, resolve } from "node:path";
import { containedIn } from "../tools/contracts.ts";
import {
  candidateExists,
  envCandidates,
  fillForPath,
  hasReference,
  isCodeFolderEnv,
  isDeviceOrNetworkPath,
  isGeneralFolderEnv,
  isLoaderEnv,
  luaTemplateFolder,
  shownPathLabel,
} from "./env-paths.ts";
import { fileUrlPath, isFileUrl, namedPath, type NamedPath } from "./files.ts";
import { OutsideItemError, type OutsideItem } from "./item.ts";

const NOT_COVERED = "not covered";

function missingPathHasFolder(abs: string): boolean {
  if (!isAbsolute(abs)) return false;
  const parent = dirname(abs);
  if (resolve(parent) === resolve(parse(parent).root)) return false;
  try {
    return statSync(parent).isDirectory();
  } catch {
    return false;
  }
}

function looksExplicit(path: string): boolean {
  return isAbsolute(path) || /^\.{1,2}(?:[\\/]|$)/.test(path) || /^~[\\/]/.test(path) || /^file:/i.test(path);
}

function isRelativeExplicit(path: string): boolean {
  return /^\.{1,2}(?:[\\/]|$)/.test(path);
}

function isTildePath(path: string): boolean {
  return /^~[\\/]/.test(path);
}

function explicitAbs(path: string, projectRoot: string | undefined): string | null {
  if (isFileUrl(path)) {
    try {
      return resolve(fileUrlPath(path));
    } catch {
      return null;
    }
  }
  if (isAbsolute(path)) return resolve(path);
  if (projectRoot && isRelativeExplicit(path)) return resolve(projectRoot, path);
  return null;
}

export interface EnvCheckDeps {
  addFile(label: string, abs: string, code?: boolean, forceLimit?: boolean): void;
  addFolder(label: string, abs: string, code?: boolean): void;
  requirePath(value: string, projectRoot: string | undefined): NamedPath | null;
  isCodeFile(abs: string): boolean;
}

export interface EnvCheckResult {
  isCoveredByCode(abs: string): boolean;
  notCovered(what: string, label: string): void;
}

const ARG_CANDIDATE_LIMIT = 1000;
const ARG_CANDIDATE_MAX_LENGTH = 4096;

export interface ArgCandidateDeps {
  addFile(label: string, abs: string, code?: boolean, forceLimit?: boolean): void;
  noteData(label: string): void;
  notCovered(what: string, label: string): void;
  isCoveredByCode(abs: string): boolean;
  isCodeFile(abs: string): boolean;
}

function candidatePath(target: string, item: OutsideItem): NamedPath | null {
  let path = namedPath(target, item.projectRoot);
  if (
    !path &&
    item.layer !== "user" &&
    item.projectRoot &&
    !isAbsolute(target) &&
    !isRelativeExplicit(target) &&
    !isFileUrl(target) &&
    /[\\/]/.test(target)
  ) {
    try {
      const relative = namedPath(`./${target}`, item.projectRoot);
      if (relative?.state === "folder") path = relative;
    } catch {}
  }
  return path;
}

export function checkArgCandidates(item: OutsideItem, value: string, what: string, deps: ArgCandidateDeps): void {
  const { addFile, noteData, notCovered, isCoveredByCode, isCodeFile } = deps;
  const nameRefused = (target: string, label: string): void => {
    const explicit = looksExplicit(target);
    if (!explicit && !candidateExists(target, item.projectRoot)) return;
    if (isTildePath(target)) {
      notCovered(what, label);
      return;
    }
    const abs = explicitAbs(target, item.projectRoot);
    if (abs === null || !explicit || missingPathHasFolder(abs) || candidateExists(target, item.projectRoot)) {
      if (!abs || !isCoveredByCode(abs)) notCovered(what, label);
    }
  };
  let count = 0;
  for (const target of envCandidates(value).paths) {
    if (target.length > ARG_CANDIDATE_MAX_LENGTH || !/[\\/.]/.test(target)) continue;
    if (++count > ARG_CANDIDATE_LIMIT) {
      notCovered(what, "more paths than can be checked");
      break;
    }
    if (isTildePath(target)) {
      notCovered(what, target);
      continue;
    }
    if (isDeviceOrNetworkPath(target)) {
      if (!isCoveredByCode(target)) notCovered(what, shownPathLabel(target));
      continue;
    }
    let path: NamedPath | null = null;
    let threw = false;
    try {
      path = candidatePath(target, item);
    } catch {
      threw = true;
    }
    if (threw || (!path && looksExplicit(target))) {
      nameRefused(target, shownPathLabel(target));
      continue;
    }
    if (!path || path.state === "missing" || target === value) continue;
    if (path.state === "file") {
      const code = isCodeFile(path.abs);
      try {
        addFile(path.label, path.abs, code);
      } catch {
        if (!isCoveredByCode(path.abs)) notCovered(what, path.label);
      }
      continue;
    }
    if (isCoveredByCode(path.abs)) continue;
    if (item.kind === "mcp-server" && item.layer === "user") noteData(path.label);
    else notCovered(what, path.label);
  }
}

export function checkCodeAndEnv(
  item: OutsideItem,
  inspectEnv: NodeJS.ProcessEnv,
  parts: Record<string, string>,
  warnings: string[],
  deps: EnvCheckDeps,
): EnvCheckResult {
  const { addFile, addFolder, requirePath, isCodeFile } = deps;
  const coveredFolders = new Set<string>();
  const coveredCodeFiles = new Set<string>();
  const coveredCodeFolders: string[] = [];
  const isCoveredByCode = (abs: string): boolean =>
    coveredCodeFiles.has(abs) || coveredCodeFolders.some((folder) => containedIn(folder, abs));
  const warnedNotCovered = new Set<string>();
  const notCovered = (what: string, label: string): void => {
    parts[`not covered ${label}`] = NOT_COVERED;
    const key = `${what}\0${label}`;
    if (warnedNotCovered.has(key)) return;
    warnedNotCovered.add(key);
    warnings.push(`${what} names ${label}, which can change without a new question; list it under code to have it checked`);
  };
  if ((item.kind === "hook" || item.kind === "mcp-server") && item.settings["code"] !== undefined) {
    const codePaths = item.settings["code"] as string[];
    for (const rawPath of codePaths) {
      const codePathError = (error: unknown): OutsideItemError => {
        const reason = error instanceof OutsideItemError ? error.message : "it cannot be checked";
        return new OutsideItemError(`code path ${rawPath} cannot be checked: ${reason}`);
      };
      let coded: NamedPath | null;
      try {
        coded = namedPath(rawPath, item.projectRoot);
        if (!coded && item.projectRoot && !isAbsolute(rawPath) && !isRelativeExplicit(rawPath) && !/^file:/i.test(rawPath)) {
          coded = namedPath(`./${rawPath}`, item.projectRoot);
        }
      } catch (e) {
        throw codePathError(e);
      }
      if (!coded || coded.state === "missing") throw new OutsideItemError(`code path ${rawPath} was not found`);
      try {
        if (coded.state === "file") {
          addFile(coded.label, coded.abs, true, true);
          coveredCodeFiles.add(coded.abs);
        } else {
          addFolder(coded.label, coded.abs, true);
          coveredCodeFolders.push(coded.abs);
        }
      } catch (e) {
        throw codePathError(e);
      }
    }
  }
  for (const [name, value] of Object.entries(item.env)) {
    const loader = isLoaderEnv(name);
    const codeFolderEnv = !loader && isCodeFolderEnv(name);
    if (loader && item.layer !== "user") {
      throw new OutsideItemError(`variable ${name} can load extra code or settings and is not allowed in a project item`);
    }
    const { paths, unclosed } = envCandidates(value);
    if (unclosed && loader) throw new OutsideItemError(`variable ${name} has an unclosed quote`);
    const upper = name.toUpperCase();
    const requireFallback = upper === "NODE_OPTIONS" || upper === "BUN_OPTIONS";
    const folders: Array<{ label: string; abs: string }> = [];
    const skipTargets = new Set<string>();
    const skipCommaParts = (target: string): void => {
      if (!target.includes(",")) return;
      for (const part of target.split(",")) {
        const trimmed = part.trim();
        if (trimmed && trimmed !== target) skipTargets.add(trimmed);
      }
    };
    const nameFailedExplicit = (target: string, label: string): void => {
      if (!looksExplicit(target) || luaTemplateFolder(target) !== null) return;
      if (isTildePath(target) || (item.layer === "user" && isRelativeExplicit(target))) {
        notCovered(`variable ${name}`, label);
        return;
      }
      const abs = explicitAbs(target, item.projectRoot);
      if (abs === null || missingPathHasFolder(abs) || candidateExists(target, item.projectRoot)) {
        if (!abs || !isCoveredByCode(abs)) notCovered(`variable ${name}`, label);
      }
    };
    const recordFile = (label: string, abs: string, code: boolean, refd: boolean, filledList: boolean): void => {
      if (item.layer !== "user" || code) {
        try {
          addFile(label, abs, code);
        } catch (e) {
          if (item.layer !== "user" && !filledList) {
            if (refd) throw new OutsideItemError(`variable ${name} names a file that cannot be checked`);
            throw e;
          }
          if (!isCoveredByCode(abs)) notCovered(`variable ${name}`, label);
        }
        return;
      }
      if (!isCoveredByCode(abs)) notCovered(`variable ${name}`, label);
    };
    for (const cand of paths) {
      const filled = fillForPath(cand, inspectEnv);
      if (filled === null) continue;
      const refd = hasReference(cand);
      const targets = refd ? envCandidates(filled).paths : [filled];
      const multiple = targets.length > 1;
      for (let targetIndex = 0; targetIndex < targets.length; targetIndex++) {
        const target = targets[targetIndex]!;
        if (skipTargets.has(target)) continue;
        const writtenLabel = multiple ? `${cand} (${targetIndex + 1})` : cand;
        if (loader) {
          let path: NamedPath | null;
          try {
            path = namedPath(target, item.projectRoot);
            if (requireFallback && (!path || path.state === "missing")) path = requirePath(target, item.projectRoot) ?? path;
          } catch {
            if (candidateExists(target, item.projectRoot)) {
              throw new OutsideItemError(`variable ${name} names a file that cannot be checked`);
            }
            continue;
          }
          if (path && refd) path = { ...path, label: writtenLabel };
          if (path && path.state !== "missing") skipCommaParts(target);
          if (path?.state === "file") addFile(path.label, path.abs, loader);
          else if (path?.state === "folder" && !folders.some((folder) => folder.abs === path.abs)) {
            folders.push({ label: path.label, abs: path.abs });
          }
          continue;
        }
        if (isTildePath(target)) {
          notCovered(`variable ${name}`, refd ? writtenLabel : target);
          continue;
        }
        if (isDeviceOrNetworkPath(target)) {
          if (!isCoveredByCode(target)) notCovered(`variable ${name}`, refd ? writtenLabel : shownPathLabel(target));
          continue;
        }
        let path: NamedPath | null = null;
        try {
          path = namedPath(target, item.projectRoot);
          if (
            !path &&
            item.layer !== "user" &&
            item.projectRoot &&
            !isAbsolute(target) &&
            !isRelativeExplicit(target) &&
            !/^file:/i.test(target) &&
            /[\\/]/.test(target)
          ) {
            try {
              const relative = namedPath(`./${target}`, item.projectRoot);
              if (relative?.state === "folder") path = relative;
            } catch {}
          }
        } catch (e) {
          if (item.layer !== "user" && !(refd && multiple)) {
            const exists = candidateExists(target, item.projectRoot);
            const ledOut = e instanceof Error && /leads out/.test(e.message);
            if (exists && (!looksExplicit(target) || ledOut)) {
              throw new OutsideItemError(`variable ${name} names a file that cannot be checked`);
            }
            nameFailedExplicit(target, refd ? writtenLabel : shownPathLabel(target));
          } else {
            nameFailedExplicit(target, refd ? writtenLabel : shownPathLabel(target));
          }
          continue;
        }
        if (!path) {
          if (looksExplicit(target)) nameFailedExplicit(target, refd ? writtenLabel : shownPathLabel(target));
          continue;
        }
        if (path.state !== "missing") skipCommaParts(target);
        const label = refd ? writtenLabel : path.label;
        if (path.state === "file") {
          recordFile(label, path.abs, isCodeFile(path.abs), refd, refd && multiple);
        } else if (path.state === "folder") {
          if (!isCoveredByCode(path.abs)) {
            let added = false;
            if (codeFolderEnv) {
              try {
                addFolder(label, path.abs, true);
                added = true;
              } catch {
                added = false;
              }
            }
            if (!added) notCovered(`variable ${name}`, label);
          }
        } else if (missingPathHasFolder(path.abs) && !isCoveredByCode(path.abs) && luaTemplateFolder(target) === null) {
          notCovered(`variable ${name}`, label);
        }
      }
    }
    if (loader) {
      const uncovered: string[] = [];
      const general = isGeneralFolderEnv(name);
      for (const folder of folders) {
        if (general) {
          uncovered.push(folder.label);
          continue;
        }
        if (coveredFolders.has(folder.abs)) continue;
        try {
          addFolder(folder.label, folder.abs, true);
          coveredFolders.add(folder.abs);
        } catch (e) {
          if (item.kind === "hook") {
            const reason = e instanceof OutsideItemError ? e.message : "it cannot be read";
            throw new OutsideItemError(`variable ${name} names the folder ${folder.label}, which cannot be checked: ${reason}`);
          }
          uncovered.push(folder.label);
        }
      }
      const base = `variable ${name} can load extra code or settings`;
      if (uncovered.length === 0) warnings.push(base);
      else if (uncovered.length === 1) warnings.push(`${base}; files inside the folder ${uncovered[0]} are not covered by this approval`);
      else warnings.push(`${base}; files inside the folders ${uncovered.join(", ")} are not covered by this approval`);
    }
  }
  return { isCoveredByCode, notCovered };
}
