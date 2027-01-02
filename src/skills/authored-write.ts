import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { sha256Hex } from "../core/state-dir.ts";
import { hashFolder } from "../outside/files.ts";
import { safeCanonicalAbs } from "../tools/path-policy.ts";
import { containedIn, norm } from "../tools/paths.ts";
import { SkillAuthoredStore } from "./authored-store.ts";
import { makeSkillApprovalCheck } from "./skill-approval.ts";
import type { Skill } from "./types.ts";

export const AUTHORED_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "write_file",
  "edit_file",
  "hashline_edit",
  "move_path",
  "delete_path",
]);

const HEX_SHA256 = /^[0-9a-f]{64}$/;
const SKILL_ROOT_NAMES = new Set([".agents", ".claude"]);

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function slashed(p: string): string {
  return p.replaceAll("\\", "/");
}

function isSkillPlace(seg0: string, seg1: string): boolean {
  const a = process.platform === "win32" ? seg0.toLowerCase() : seg0;
  const b = process.platform === "win32" ? seg1.toLowerCase() : seg1;
  return SKILL_ROOT_NAMES.has(a) && b === "skills";
}

export function isAuthoredWriteTool(toolName: string): boolean {
  return AUTHORED_WRITE_TOOLS.has(toolName);
}

export interface SkillFolderTarget {
  dir: string;
  name: string;
  relPath: string;
}

export interface SkillFolderHash {
  entries: Record<string, string>;
  hash: string;
}

export function hashSkillFolderEntries(skillDir: string): SkillFolderHash {
  const entries = hashFolder(skillDir);
  const sortedEntries = Object.keys(entries)
    .sort(compareText)
    .map((key) => [key, entries[key]]);
  return { entries, hash: sha256Hex(JSON.stringify(sortedEntries)) };
}

export function skillFolderTarget(absPath: string, projectRoot: string): SkillFolderTarget | null {
  const rootReal = safeCanonicalAbs(resolve(projectRoot));
  const absReal = safeCanonicalAbs(resolve(absPath));
  if (!containedIn(rootReal, absReal)) return null;
  const rel = slashed(relative(rootReal, absReal));
  if (rel === "" || rel === ".." || rel.startsWith("../")) return null;
  const parts = rel.split("/").filter((seg) => seg.length > 0);
  if (parts.length < 3) return null;
  if (!isSkillPlace(parts[0]!, parts[1]!)) return null;
  const name = parts[2]!;
  if (name === "." || name === "..") return null;
  const dir = join(rootReal, parts[0]!, parts[1]!, name);
  if (existsSync(dir)) {
    try {
      const lst = lstatSync(dir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
      const realDir = realpathSync.native(dir);
      if (!containedIn(rootReal, realDir)) return null;
      return { dir: realDir, name, relPath: parts.slice(3).join("/") };
    } catch {
      return null;
    }
  }
  return { dir: safeCanonicalAbs(dir), name, relPath: parts.slice(3).join("/") };
}

interface FolderPreState {
  dir: string;
  name: string;
  exists: boolean;
  entries: Record<string, string>;
  hash: string | null;
  eligible: boolean;
}

export interface AuthoredWriteSnapshot {
  toolName: string;
  stateDir: string;
  projectRoot: string;
  target: SkillFolderTarget | null;
  fromTarget: SkillFolderTarget | null;
  toTarget: SkillFolderTarget | null;
  folders: Map<string, FolderPreState>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function captureFolder(
  target: SkillFolderTarget,
  authoredStore: SkillAuthoredStore,
  isApproved: (dir: string, name: string, hash: string) => boolean,
  onWarning?: (message: string) => void,
): FolderPreState {
  if (!existsSync(target.dir)) {
    return {
      dir: target.dir,
      name: target.name,
      exists: false,
      entries: {},
      hash: null,
      eligible: true,
    };
  }
  try {
    const lst = lstatSync(target.dir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { dir: target.dir, name: target.name, exists: true, entries: {}, hash: null, eligible: false };
    }
    const { entries, hash } = hashSkillFolderEntries(target.dir);
    if (Object.keys(entries).length === 0) {
      return { dir: target.dir, name: target.name, exists: true, entries, hash, eligible: false };
    }
    let eligible = false;
    try {
      eligible = authoredStore.isAuthored(target.dir, hash) || isApproved(target.dir, target.name, hash);
    } catch (err) {
      onWarning?.(`could not check authored or approval record for skill "${target.name}": ${errorMessage(err)}`);
    }
    return { dir: target.dir, name: target.name, exists: true, entries, hash, eligible };
  } catch (err) {
    onWarning?.(`could not inspect skill folder "${target.name}" before write: ${errorMessage(err)}`);
    return { dir: target.dir, name: target.name, exists: true, entries: {}, hash: null, eligible: false };
  }
}

function resolveArgPath(raw: unknown, projectRoot: string): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  return resolve(projectRoot, raw);
}

function sameFolder(a: string, b: string): boolean {
  return norm(a) === norm(b);
}

export interface CaptureAuthoredOptions {
  toolName: string;
  args: unknown;
  abs?: string;
  projectRoot: string;
  stateDir?: string;
  authoredStore?: SkillAuthoredStore;
  isApproved?: (skillDir: string, skillName: string, hash: string) => boolean;
  onWarning?: (message: string) => void;
}

export function captureAuthoredSnapshot(opts: CaptureAuthoredOptions): AuthoredWriteSnapshot | null {
  try {
    if (!opts.stateDir || !isAuthoredWriteTool(opts.toolName)) return null;
    const rec = typeof opts.args === "object" && opts.args !== null ? (opts.args as Record<string, unknown>) : null;
    if (!rec) return null;

    let target: SkillFolderTarget | null = null;
    let fromTarget: SkillFolderTarget | null = null;
    let toTarget: SkillFolderTarget | null = null;

    if (opts.toolName === "move_path") {
      const fromAbs = resolveArgPath(rec.from, opts.projectRoot);
      const toAbs = resolveArgPath(rec.to, opts.projectRoot);
      fromTarget = fromAbs ? skillFolderTarget(fromAbs, opts.projectRoot) : null;
      toTarget = toAbs ? skillFolderTarget(toAbs, opts.projectRoot) : null;
      if (!fromTarget && !toTarget) return null;
    } else {
      const pathAbs = opts.abs ?? resolveArgPath(rec.path, opts.projectRoot);
      target = pathAbs ? skillFolderTarget(pathAbs, opts.projectRoot) : null;
      if (!target || target.relPath === "") return null;
    }

    const authoredStore = opts.authoredStore ?? new SkillAuthoredStore(opts.stateDir);
    const checkApproved =
      opts.isApproved ??
      ((dir: string, name: string, hash: string): boolean => {
        const checker = makeSkillApprovalCheck(opts.stateDir!, opts.projectRoot);
        const pseudo: Skill = {
          name,
          layer: "project",
          dir,
          description: "",
          body: "",
          raw: "",
          hash,
          textOnly: false,
          manualOnly: false,
          allowedTools: [],
          requiresTools: [],
          paths: [],
        };
        return checker(pseudo);
      });

    const folders = new Map<string, FolderPreState>();
    const add = (t: SkillFolderTarget | null): void => {
      if (!t) return;
      const key = norm(t.dir);
      if (!folders.has(key)) folders.set(key, captureFolder(t, authoredStore, checkApproved, opts.onWarning));
    };
    add(target);
    add(fromTarget);
    add(toTarget);

    return {
      toolName: opts.toolName,
      stateDir: opts.stateDir,
      projectRoot: opts.projectRoot,
      target,
      fromTarget,
      toTarget,
      folders,
    };
  } catch (err) {
    opts.onWarning?.(`could not prepare authored skill record before write: ${errorMessage(err)}`);
    return null;
  }
}

function entriesEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const keysA = Object.keys(a).sort(compareText);
  const keysB = Object.keys(b).sort(compareText);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i]!;
    if (k !== keysB[i] || a[k] !== b[k]) return false;
  }
  return true;
}

function removeSubtree(entries: Record<string, string>, relPath: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  const prefix = `${relPath}/`;
  for (const [k, v] of Object.entries(entries)) {
    if (k === relPath || k.startsWith(prefix)) continue;
    out[k] = v;
  }
  return out;
}

function moveSubtree(
  fromEntries: Record<string, string>,
  fromRel: string,
  toRel: string,
): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (fromRel === "") {
    for (const [k, v] of Object.entries(fromEntries)) {
      const dest = toRel === "" ? k : `${toRel}/${k}`;
      out[dest] = v;
    }
    return out;
  }
  const prefix = `${fromRel}/`;
  for (const [k, v] of Object.entries(fromEntries)) {
    if (k === fromRel) {
      out[toRel] = v;
    } else if (k.startsWith(prefix)) {
      const rest = k.slice(prefix.length);
      out[toRel === "" ? rest : `${toRel}/${rest}`] = v;
    }
  }
  return out;
}

function recordIfMatches(
  dir: string,
  expected: Record<string, string>,
  store: SkillAuthoredStore,
  runId: string,
  at: string,
  onWarning?: (message: string) => void,
): boolean {
  if (Object.keys(expected).length === 0) return false;
  if (!existsSync(dir)) return false;
  let post: SkillFolderHash;
  try {
    post = hashSkillFolderEntries(dir);
  } catch (err) {
    onWarning?.(`could not hash skill folder after write: ${errorMessage(err)}`);
    return false;
  }
  if (!entriesEqual(post.entries, expected)) return false;
  try {
    store.record({ dir, hash: post.hash, runId, at });
  } catch (err) {
    onWarning?.(`could not save authored skill record: ${errorMessage(err)}`);
    return false;
  }
  return true;
}

export interface RecordAuthoredOptions {
  runId: string;
  now?: string;
  authoredStore?: SkillAuthoredStore;
  onWarning?: (message: string) => void;
}

export function recordAuthoredAfterWrite(
  snapshot: AuthoredWriteSnapshot | null,
  output: unknown,
  opts: RecordAuthoredOptions,
): string[] {
  if (!snapshot || typeof output !== "object" || output === null) return [];
  try {
    const out = output as Record<string, unknown>;
    const store = opts.authoredStore ?? new SkillAuthoredStore(snapshot.stateDir);
    const at = opts.now ?? new Date().toISOString();
    const recorded: string[] = [];

    if (snapshot.toolName === "write_file" || snapshot.toolName === "edit_file" || snapshot.toolName === "hashline_edit") {
      const target = snapshot.target;
      if (!target) return [];
      const pre = snapshot.folders.get(norm(target.dir));
      if (!pre || !pre.eligible) return [];
      const postSha = out.postSha256;
      if (typeof postSha !== "string" || !HEX_SHA256.test(postSha)) return [];
      const expected = { ...pre.entries, [target.relPath]: postSha };
      if (recordIfMatches(pre.dir, expected, store, opts.runId, at, opts.onWarning)) recorded.push(pre.dir);
      return recorded;
    }

    if (snapshot.toolName === "delete_path") {
      const target = snapshot.target;
      if (!target) return [];
      const pre = snapshot.folders.get(norm(target.dir));
      if (!pre || !pre.eligible) return [];
      const expected =
        out.kind === "directory"
          ? removeSubtree(pre.entries, target.relPath)
          : (() => {
              const copy = { ...pre.entries };
              delete copy[target.relPath];
              return copy;
            })();
      if (recordIfMatches(pre.dir, expected, store, opts.runId, at, opts.onWarning)) recorded.push(pre.dir);
      return recorded;
    }

    if (snapshot.toolName === "move_path") {
      const fromTarget = snapshot.fromTarget;
      const toTarget = snapshot.toTarget;
      if (fromTarget && toTarget && sameFolder(fromTarget.dir, toTarget.dir)) {
        const pre = snapshot.folders.get(norm(fromTarget.dir));
        if (!pre || !pre.eligible || fromTarget.relPath === "" || toTarget.relPath === "") return [];
        const moved = moveSubtree(pre.entries, fromTarget.relPath, toTarget.relPath);
        const expected = { ...removeSubtree(pre.entries, fromTarget.relPath), ...moved };
        if (recordIfMatches(pre.dir, expected, store, opts.runId, at, opts.onWarning)) recorded.push(pre.dir);
        return recorded;
      }
      const fromPre = fromTarget ? snapshot.folders.get(norm(fromTarget.dir)) : undefined;
      const toPre = toTarget ? snapshot.folders.get(norm(toTarget.dir)) : undefined;

      if (fromTarget && fromPre && fromPre.eligible && fromTarget.relPath !== "") {
        const expectedFrom = removeSubtree(fromPre.entries, fromTarget.relPath);
        if (recordIfMatches(fromPre.dir, expectedFrom, store, opts.runId, at, opts.onWarning)) recorded.push(fromPre.dir);
      }

      // Never bless files moved in from outside an eligible (authored or approved) skill folder.
      if (toTarget && toPre && toPre.eligible && fromTarget && fromPre && fromPre.exists && fromPre.eligible) {
        const moved = moveSubtree(fromPre.entries, fromTarget.relPath, toTarget.relPath);
        const base =
          toTarget.relPath === "" ? {} : removeSubtree(toPre.entries, toTarget.relPath);
        const expectedTo = { ...base, ...moved };
        if (recordIfMatches(toPre.dir, expectedTo, store, opts.runId, at, opts.onWarning)) recorded.push(toPre.dir);
      }
      return recorded;
    }

    return [];
  } catch (err) {
    opts.onWarning?.(`could not record authored skill write: ${errorMessage(err)}`);
    return [];
  }
}
