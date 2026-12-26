import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { norm } from "../tools/paths.ts";
import type { Skill } from "./types.ts";

export const MAX_EVAL_CASES = 50;

export interface SkillEvalFile {
  path: string;
  sourcePath: string;
}

export interface SkillEvalCase {
  id: string;
  prompt: string;
  expectedOutput: string;
  files: SkillEvalFile[];
  expectations: string[];
}

export interface LoadedSkillEvals {
  skillName: string;
  evalFile: string;
  cases: SkillEvalCase[];
}

function fail(skillName: string, message: string): never {
  throw new Error(`evals for skill "${skillName}" are not valid: ${message}`);
}

export function fileIdentity(path: string): string | null {
  try {
    const stats = statSync(path, { bigint: true });
    return stats.isFile() && stats.ino !== 0n ? `${stats.dev}:${stats.ino}` : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[], where: string, skillName: string): void {
  const actual = Object.keys(value);
  const missing = expected.filter((key) => !actual.includes(key));
  const extra = actual.filter((key) => !expected.includes(key));
  if (missing.length > 0) fail(skillName, `${where} is missing ${missing.join(", ")}`);
  if (extra.length > 0) fail(skillName, `${where} has unknown field ${extra.join(", ")}`);
}

function insideRoot(root: string, relativePath: string, skillName: string, label: string): string {
  if (relativePath.includes("\0")) fail(skillName, `${label} contains a null byte`);
  if (relativePath.trim() === "") fail(skillName, `${label} must not be empty`);
  if (isAbsolute(relativePath)) fail(skillName, `${label} must be relative to the skill folder: ${relativePath}`);
  const joined = resolve(root, relativePath);
  let real: string;
  try {
    real = realpathSync(joined);
  } catch {
    fail(skillName, `${label} does not exist: ${relativePath}`);
  }
  const rel = relative(root, real);
  if (rel === "" || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
    fail(skillName, `${label} leaves the skill folder: ${relativePath}`);
  }
  let stats;
  try {
    stats = statSync(real);
  } catch {
    fail(skillName, `${label} cannot be read: ${relativePath}`);
  }
  if (!stats.isFile()) fail(skillName, `${label} is not a regular file: ${relativePath}`);
  return real;
}

export function loadSkillEvals(skill: Pick<Skill, "name" | "dir">): LoadedSkillEvals {
  let root: string;
  try {
    root = realpathSync(resolve(skill.dir));
  } catch {
    fail(skill.name, `skill folder does not exist: ${skill.dir}`);
  }
  const evalRel = join("evals", "evals.json");
  const evalPath = join(root, evalRel);
  if (!existsSync(evalPath)) fail(skill.name, "missing evals/evals.json in the skill folder");
  const evalFile = insideRoot(root, evalRel, skill.name, "evals/evals.json");
  const evalId = fileIdentity(evalFile);
  let raw: string;
  try {
    raw = readFileSync(evalFile, "utf8");
  } catch {
    fail(skill.name, "could not read evals/evals.json");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    fail(skill.name, `evals/evals.json is not valid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  if (!isRecord(parsed)) fail(skill.name, "evals/evals.json must hold one object");
  exactKeys(parsed, ["skill_name", "evals"], "evals/evals.json", skill.name);
  if (typeof parsed.skill_name !== "string" || parsed.skill_name.trim() === "") {
    fail(skill.name, "skill_name must be a non-empty string");
  }
  if (parsed.skill_name !== skill.name) {
    fail(skill.name, `skill_name is "${parsed.skill_name}" but the skill is "${skill.name}"`);
  }
  if (!Array.isArray(parsed.evals)) fail(skill.name, "evals must be a list of cases");
  if (parsed.evals.length === 0) fail(skill.name, "evals must contain at least one case");
  if (parsed.evals.length > MAX_EVAL_CASES) {
    fail(skill.name, `evals has ${parsed.evals.length} cases; at most ${MAX_EVAL_CASES} are allowed`);
  }

  const seenIds = new Set<string>();
  const cases: SkillEvalCase[] = [];
  parsed.evals.forEach((entry, index) => {
    const where = `evals[${index}]`;
    if (!isRecord(entry)) fail(skill.name, `${where} must be an object`);
    const allowed = ["id", "prompt", "expected_output", "files", "expectations", "assertions"];
    const actual = Object.keys(entry);
    const missing = ["id", "prompt", "expected_output"].filter((key) => !actual.includes(key));
    const extra = actual.filter((key) => !allowed.includes(key));
    if (missing.length > 0) fail(skill.name, `${where} is missing ${missing.join(", ")}`);
    if (extra.length > 0) fail(skill.name, `${where} has unknown field ${extra.join(", ")}`);
    let id: string;
    if (typeof entry.id === "string") {
      if (entry.id.trim() === "") fail(skill.name, `${where}.id must be a non-empty string`);
      id = entry.id.trim();
    } else if (typeof entry.id === "number" && Number.isInteger(entry.id)) {
      id = String(entry.id);
    } else {
      fail(skill.name, `${where}.id must be a non-empty string or an integer`);
    }
    if (seenIds.has(id)) fail(skill.name, `${where}.id "${id}" is used more than once`);
    seenIds.add(id);
    if (typeof entry.prompt !== "string" || entry.prompt.trim() === "") {
      fail(skill.name, `${where}.prompt must be a non-empty string`);
    }
    if (typeof entry.expected_output !== "string") {
      fail(skill.name, `${where}.expected_output must be a string`);
    }
    if (entry.files !== undefined && !Array.isArray(entry.files)) {
      fail(skill.name, `${where}.files must be a list`);
    }
    const rawFiles: unknown[] = Array.isArray(entry.files) ? entry.files : [];
    if (entry.expectations !== undefined && entry.assertions !== undefined) {
      fail(skill.name, `${where} has both expectations and assertions; use only one`);
    }
    const expectationsKey = entry.assertions !== undefined ? "assertions" : "expectations";
    const rawExpectations = entry[expectationsKey];
    if (rawExpectations !== undefined && !Array.isArray(rawExpectations)) {
      fail(skill.name, `${where}.${expectationsKey} must be a list`);
    }
    const files: SkillEvalFile[] = [];
    const seenFiles = new Set<string>();
    rawFiles.forEach((file, fileIndex) => {
      if (typeof file !== "string" || file.trim() === "") {
        fail(skill.name, `${where}.files[${fileIndex}] must be a non-empty relative path string`);
      }
      const real = insideRoot(root, file, skill.name, `${where}.files[${fileIndex}]`);
      if (norm(real) === norm(evalFile) || (evalId !== null && fileIdentity(real) === evalId)) {
        fail(skill.name, `${where}.files[${fileIndex}] must not be evals/evals.json because it holds the expected answers`);
      }
      const rel = relative(root, real).split(sep).join("/");
      if (!seenFiles.has(rel)) {
        seenFiles.add(rel);
        files.push({ path: rel, sourcePath: real });
      }
    });
    const expectations: string[] = [];
    if (rawExpectations !== undefined) {
      rawExpectations.forEach((expectation, expIndex) => {
        if (typeof expectation !== "string" || expectation.trim() === "") {
          fail(skill.name, `${where}.${expectationsKey}[${expIndex}] must be a non-empty string`);
        }
        expectations.push(expectation.trim());
      });
    }
    if (expectations.length === 0 && entry.expected_output.trim() === "") {
      fail(skill.name, `${where} has no expectations and expected_output is empty`);
    }
    cases.push({ id, prompt: entry.prompt, expectedOutput: entry.expected_output, files, expectations });
  });

  return { skillName: parsed.skill_name, evalFile, cases };
}
