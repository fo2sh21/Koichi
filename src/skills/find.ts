import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";
import { sha256Hex } from "../core/state-dir.ts";
import { hashFolder } from "../outside/files.ts";
import { containedIn } from "../tools/contracts.ts";
import { parseSkillFile } from "./frontmatter.ts";
import { SkillLoadError, walkSkillFolder } from "./skill-folder.ts";
import type { Skill, SkillLayer, SkillWarning } from "./types.ts";

const MAX_SKILLS_PER_PLACE = 200;

export interface FindSkillsOptions {
  home?: string;
  projectRoot?: string;
  projectTrusted?: boolean;
}

export interface ShadowedSkill {
  dir: string;
  reason: string;
  copyOf?: string;
}

export interface FindSkillsResult {
  skills: Skill[];
  warnings: SkillWarning[];
  shadowed?: ShadowedSkill[];
}

export type FreshSkillResult = { skill: Skill } | { warning: SkillWarning };

interface SkillContext {
  projectRoot?: string;
}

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
  shadowed: ShadowedSkill[],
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
      if (existing.hash === skill.hash) {
        if (existing.dir !== skill.dir) shadowed.push({ dir: skill.dir, reason: "", copyOf: existing.name });
        continue;
      }
      const existingPath = join(existing.dir, "SKILL.md");
      const otherPath = join(skill.dir, "SKILL.md");
      const reason = `skill "${skill.name}" differs between ${existingPath} and ${otherPath}; using ${existingPath}`;
      warnings.push({ path: otherPath, message: reason });
      shadowed.push({ dir: skill.dir, reason });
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
  const shadowed: ShadowedSkill[] = [];
  const user = options.home ? scanLayer("user", resolve(options.home), undefined, warnings, shadowed) : new Map<string, Skill>();
  let project = new Map<string, Skill>();
  if (options.projectRoot) {
    const projectRoot = resolve(options.projectRoot);
    if (options.projectTrusted) {
      project = scanLayer("project", projectRoot, projectRoot, warnings, shadowed);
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
    const existing = merged.get(name);
    if (!existing) {
      merged.set(name, skill);
      continue;
    }
    if (existing.hash === skill.hash) {
      if (existing.dir !== skill.dir) shadowed.push({ dir: skill.dir, reason: "", copyOf: existing.name });
      continue;
    }
    const winnerPath = join(existing.dir, "SKILL.md");
    const hiddenPath = join(skill.dir, "SKILL.md");
    const reason = `skill "${name}" at ${hiddenPath} is hidden by your skill at ${winnerPath}`;
    warnings.push({ path: hiddenPath, message: reason });
    shadowed.push({ dir: skill.dir, reason });
  }
  const skills = [...merged.values()].sort((a, b) => compareText(a.name, b.name));
  return shadowed.length > 0 ? { skills, warnings, shadowed } : { skills, warnings };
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
