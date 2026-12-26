import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";
import { sha256Hex } from "../core/state-dir.ts";
import { hashFolder } from "../outside/files.ts";
import { containedIn } from "../tools/contracts.ts";
import { parseSkillFile } from "./frontmatter.ts";
import type { Skill, SkillLayer, SkillWarning } from "./types.ts";

const MAX_SKILL_FILES = 200;
const MAX_SKILL_BYTES = 5 * 1024 * 1024;
const MAX_SKILLS_PER_PLACE = 200;

export interface FindSkillsOptions {
  home?: string;
  projectRoot?: string;
  projectTrusted?: boolean;
}

export interface FindSkillsResult {
  skills: Skill[];
  warnings: SkillWarning[];
}

export type FreshSkillResult = { skill: Skill } | { warning: SkillWarning };

interface SkillContext {
  projectRoot?: string;
}

interface WalkEntry {
  label: string;
  abs: string;
  mode: number;
  symlinkToFolder: boolean;
}

class SkillLoadError extends Error {}

const skillContexts = new WeakMap<Skill, SkillContext>();

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function slashed(path: string): string {
  return path.replaceAll("\\", "/");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function startsWithShebang(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(2);
    const count = readSync(fd, head, 0, 2, 0);
    return count === 2 && head[0] === 0x23 && head[1] === 0x21;
  } finally {
    closeSync(fd);
  }
}

function allowedName(name: string): { allowed: boolean; text: boolean } {
  const base = basename(name);
  const lower = base.toLowerCase();
  if (lower === "license" || lower === "notice") return { allowed: true, text: true };
  const ext = base.slice(base.lastIndexOf("."));
  if (ext === ".md" || ext === ".txt") return { allowed: true, text: true };
  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".gif" || ext === ".webp") {
    return { allowed: true, text: false };
  }
  return { allowed: false, text: false };
}

type TargetState = "ok" | "missing" | "outside" | "unreadable";

function projectTargetState(projectRoot: string, targetAbs: string): TargetState {
  const rootAbs = resolve(projectRoot);
  let rootReal: string;
  try {
    rootReal = realpathSync(rootAbs);
  } catch {
    return "missing";
  }
  const rel = relative(rootAbs, targetAbs);
  if (rel === "") return "ok";
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return "outside";
  let current = rootAbs;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    let real: string;
    try {
      real = realpathSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
    }
    if (!containedIn(rootReal, real)) return "outside";
  }
  try {
    return statSync(current).isDirectory() ? "ok" : "missing";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
  }
}

function userPlaceState(placeDir: string): TargetState {
  try {
    return statSync(placeDir).isDirectory() ? "ok" : "missing";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
  }
}

function walkSkillFolder(base: string): { entries: WalkEntry[]; files: number; bytes: number; textOnly: boolean } {
  const files: WalkEntry[] = [];
  let fileCount = 0;
  let totalBytes = 0;
  let textOnly = true;
  const visit = (folder: string, prefix: string): void => {
    let names: string[];
    try {
      names = readdirSync(folder).sort(compareText);
    } catch {
      throw new SkillLoadError("skill folder could not be read");
    }
    for (const name of names) {
      const abs = join(folder, name);
      const label = prefix === "" ? name : `${prefix}/${name}`;
      let stat;
      try {
        stat = lstatSync(abs);
      } catch {
        throw new SkillLoadError(`"${label}" could not be read`);
      }
      let real: string;
      try {
        real = realpathSync(abs);
      } catch {
        throw new SkillLoadError(`"${label}" could not be read`);
      }
      if (!containedIn(base, real)) {
        throw new SkillLoadError(`"${label}" is a link that leads out of the skill folder`);
      }
      if (stat.isSymbolicLink()) {
        fileCount += 1;
        if (fileCount > MAX_SKILL_FILES) throw new SkillLoadError("skill has more than 200 files");
        let target;
        try {
          target = statSync(abs);
        } catch {
          throw new SkillLoadError(`"${label}" could not be read`);
        }
        if (target.isDirectory()) {
          files.push({ label, abs, mode: 0, symlinkToFolder: true });
        } else if (target.isFile()) {
          files.push({ label, abs, mode: target.mode, symlinkToFolder: false });
        } else {
          throw new SkillLoadError(`"${label}" is not a normal file`);
        }
        continue;
      }
      if (stat.isDirectory()) {
        visit(abs, label);
        continue;
      }
      if (!stat.isFile()) throw new SkillLoadError(`"${label}" is not a normal file`);
      fileCount += 1;
      if (fileCount > MAX_SKILL_FILES) throw new SkillLoadError("skill has more than 200 files");
      totalBytes += stat.size;
      if (totalBytes > MAX_SKILL_BYTES) throw new SkillLoadError("skill is larger than 5 MB");
      files.push({ label, abs, mode: stat.mode, symlinkToFolder: false });
    }
  };
  visit(base, "");
  if (!files.some((entry) => entry.label === "SKILL.md")) {
    throw new SkillLoadError("SKILL.md is missing");
  }
  for (const entry of files) {
    const kind = allowedName(entry.label);
    if (!kind.allowed) {
      textOnly = false;
      continue;
    }
    if (!kind.text) continue;
    if (entry.symlinkToFolder) {
      textOnly = false;
      continue;
    }
    if (process.platform !== "win32" && (entry.mode & 0o111) !== 0) textOnly = false;
    if (entry.label !== "SKILL.md") {
      try {
        if (startsWithShebang(entry.abs)) textOnly = false;
      } catch {
        throw new SkillLoadError(`"${entry.label}" could not be read`);
      }
    }
  }
  return { entries: files, files: fileCount, bytes: totalBytes, textOnly };
}

function loadSkillFolder(skillDir: string, folderName: string, layer: SkillLayer, projectRoot: string | undefined): Skill {
  const dir = resolve(skillDir);
  if (layer === "project") {
    if (projectRoot === undefined) throw new SkillLoadError("project root is missing");
    const state = projectTargetState(projectRoot, dir);
    if (state === "outside") throw new SkillLoadError("skill folder leads out of the project");
    if (state === "unreadable") throw new SkillLoadError("skill folder could not be read");
    if (state === "missing") throw new SkillLoadError("skill folder is missing");
  }
  let base: string;
  try {
    base = realpathSync(dir);
  } catch {
    throw new SkillLoadError("skill folder could not be read");
  }
  const walked = walkSkillFolder(base);
  const skillEntry = walked.entries.find((entry) => entry.label === "SKILL.md")!;
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(base, "SKILL.md"));
  } catch {
    throw new SkillLoadError("SKILL.md could not be read");
  }
  let textOnly = walked.textOnly;
  if (bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21) textOnly = false;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new SkillLoadError("SKILL.md is not valid UTF-8");
  }
  const parsed = parseSkillFile(text, folderName);
  if ("error" in parsed) throw new SkillLoadError(parsed.error);

  let folderEntries: Record<string, string>;
  try {
    folderEntries = hashFolder(dir);
  } catch (error) {
    throw new SkillLoadError(errorText(error));
  }
  const skillHash = sha256Hex(bytes);
  let expectedKey = "SKILL.md";
  if (skillEntry.symlinkToFolder === false) {
    try {
      if (lstatSync(join(base, "SKILL.md")).isSymbolicLink()) {
        expectedKey = slashed(relative(base, realpathSync(join(base, "SKILL.md"))));
      }
    } catch {
      throw new SkillLoadError("SKILL.md could not be read");
    }
  }
  if (folderEntries[expectedKey] !== skillHash) {
    throw new SkillLoadError("SKILL.md changed while it was being read");
  }
  const sortedEntries = Object.keys(folderEntries)
    .sort(compareText)
    .map((key) => [key, folderEntries[key]]);
  const hash = sha256Hex(JSON.stringify(sortedEntries));
  const skill: Skill = {
    name: parsed.name,
    layer,
    dir,
    description: parsed.description,
    body: parsed.body,
    raw: parsed.raw,
    hash,
    textOnly,
    manualOnly: parsed.manualOnly,
    allowedTools: parsed.allowedTools,
    requiresTools: parsed.requiresTools,
    paths: parsed.paths,
  };
  if (parsed.argumentHint !== undefined) skill.argumentHint = parsed.argumentHint;
  return skill;
}

interface Candidate {
  dir: string;
  folderName: string;
}

function listSkillFolders(
  placeDir: string,
  layer: SkillLayer,
  projectRoot: string | undefined,
  warnings: SkillWarning[],
): Candidate[] {
  let names: string[];
  try {
    names = readdirSync(placeDir).sort(compareText);
  } catch {
    warnings.push({ path: placeDir, message: "skills folder could not be read" });
    return [];
  }
  const candidates: Candidate[] = [];
  for (const name of names) {
    const skillDir = join(placeDir, name);
    if (layer === "project") {
      const state = projectTargetState(projectRoot!, skillDir);
      if (state === "outside") {
        warnings.push({ path: skillDir, message: "skill folder leads out of the project and was not loaded" });
        continue;
      }
      if (state === "unreadable") {
        warnings.push({ path: skillDir, message: "skill folder could not be read" });
        continue;
      }
      if (state === "missing") continue;
    } else {
      let stat;
      try {
        stat = lstatSync(skillDir);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) {
        if (!stat.isSymbolicLink()) continue;
        try {
          if (!statSync(skillDir).isDirectory()) continue;
        } catch {
          continue;
        }
      }
    }
    let rootNames: string[];
    try {
      rootNames = readdirSync(skillDir);
    } catch {
      warnings.push({ path: skillDir, message: "skill folder could not be read" });
      continue;
    }
    if (!rootNames.includes("SKILL.md")) continue;
    let skillStat;
    try {
      skillStat = lstatSync(join(skillDir, "SKILL.md"));
    } catch {
      continue;
    }
    if (!skillStat.isFile() && !skillStat.isSymbolicLink()) continue;
    candidates.push({ dir: skillDir, folderName: name });
  }
  if (candidates.length > MAX_SKILLS_PER_PLACE) {
    warnings.push({ path: placeDir, message: "more than 200 skills in this folder; none were loaded" });
    return [];
  }
  return candidates;
}

function scanLayer(
  layer: SkillLayer,
  base: string,
  projectRoot: string | undefined,
  warnings: SkillWarning[],
): Map<string, Skill> {
  const byName = new Map<string, Skill>();
  for (const placeDir of [join(base, ".agents", "skills"), join(base, ".claude", "skills")]) {
    let state: TargetState;
    if (layer === "project") {
      state = projectTargetState(projectRoot!, placeDir);
      if (state === "outside") {
        warnings.push({ path: placeDir, message: "skills folder leads out of the project and was not loaded" });
        continue;
      }
      if (state === "unreadable") {
        warnings.push({ path: placeDir, message: "skills folder could not be read" });
        continue;
      }
      if (state === "missing") continue;
    } else {
      state = userPlaceState(placeDir);
      if (state === "unreadable") {
        warnings.push({ path: placeDir, message: "skills folder could not be read" });
        continue;
      }
      if (state === "missing") continue;
    }
    for (const candidate of listSkillFolders(placeDir, layer, projectRoot, warnings)) {
      let skill: Skill;
      try {
        skill = loadSkillFolder(candidate.dir, candidate.folderName, layer, projectRoot);
      } catch (error) {
        warnings.push({ path: join(candidate.dir, "SKILL.md"), message: errorText(error) });
        continue;
      }
      skillContexts.set(skill, { projectRoot });
      const existing = byName.get(skill.name);
      if (existing === undefined) {
        byName.set(skill.name, skill);
        continue;
      }
      if (existing.hash === skill.hash) continue;
      const existingPath = join(existing.dir, "SKILL.md");
      const otherPath = join(skill.dir, "SKILL.md");
      warnings.push({
        path: otherPath,
        message: `skill "${skill.name}" differs between ${existingPath} and ${otherPath}; using ${existingPath}`,
      });
    }
  }
  return byName;
}

function placeLooksPresent(placeDir: string): boolean {
  try {
    const stat = lstatSync(placeDir);
    return stat.isDirectory() || stat.isSymbolicLink();
  } catch {
    return false;
  }
}

export function findSkills(options: FindSkillsOptions = {}): FindSkillsResult {
  const warnings: SkillWarning[] = [];
  const user = options.home ? scanLayer("user", resolve(options.home), undefined, warnings) : new Map<string, Skill>();
  let project = new Map<string, Skill>();
  if (options.projectRoot) {
    const projectRoot = resolve(options.projectRoot);
    if (options.projectTrusted) {
      project = scanLayer("project", projectRoot, projectRoot, warnings);
    } else {
      for (const placeDir of [join(projectRoot, ".agents", "skills"), join(projectRoot, ".claude", "skills")]) {
        if (placeLooksPresent(placeDir)) {
          warnings.push({
            path: placeDir,
            message: 'project skills folder is not trusted; run "koichi trust" to turn its skills on',
          });
          break;
        }
      }
    }
  }
  const merged = new Map<string, Skill>(user);
  for (const [name, skill] of project) {
    if (!merged.has(name)) merged.set(name, skill);
  }
  const skills = [...merged.values()].sort((a, b) => compareText(a.name, b.name));
  return { skills, warnings };
}

function deriveProjectRoot(dir: string): string {
  return resolve(dir, "..", "..", "..");
}

export function readSkillFresh(skill: Skill): FreshSkillResult {
  const context = skillContexts.get(skill);
  const projectRoot = skill.layer === "project" ? context?.projectRoot ?? deriveProjectRoot(skill.dir) : undefined;
  try {
    const fresh = loadSkillFolder(skill.dir, basename(resolve(skill.dir)), skill.layer, projectRoot);
    skillContexts.set(fresh, { projectRoot });
    return { skill: fresh };
  } catch (error) {
    return { warning: { path: join(skill.dir, "SKILL.md"), message: errorText(error) } };
  }
}
