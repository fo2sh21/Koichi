import {
  extractBlocks,
  parseListField,
  parseMetadata,
  parseScalarField,
  stripComment,
} from "./frontmatter-yaml.ts";

export interface ParsedSkill {
  name: string;
  description: string;
  body: string;
  raw: string;
  allowedTools: string[];
  requiresTools: string[];
  paths: string[];
  manualOnly: boolean;
  argumentHint?: string;
}

export interface SkillParseFailure {
  error: string;
}

export type SkillParseResult = ParsedSkill | SkillParseFailure;

const MAX_SKILL_CHARS = 60_000;
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const KNOWN_KEYS = new Set([
  "name",
  "description",
  "allowed-tools",
  "paths",
  "argument-hint",
  "disable-model-invocation",
  "metadata",
]);

function fail(error: string): SkillParseFailure {
  return { error };
}

function readLine(text: string, start: number): { line: string; next: number } {
  const nl = text.indexOf("\n", start);
  if (nl === -1) return { line: text.slice(start), next: text.length };
  const end = nl > start && text[nl - 1] === "\r" ? nl - 1 : nl;
  return { line: text.slice(start, end), next: nl + 1 };
}

function trimBlankLines(text: string): string {
  let first = 0;
  while (first < text.length && " \t\r\n".includes(text[first]!)) first++;
  if (first === text.length) return "";
  let last = text.length;
  while (" \t\r\n".includes(text[last - 1]!)) last--;
  const start = text.lastIndexOf("\n", first - 1) + 1;
  const end = text.indexOf("\n", last);
  const lineEnd = end === -1 ? text.length : end;
  return text.slice(first === 0 ? 0 : start, text[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd);
}

function cleanDescription(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseSkillFile(text: string, folderName: string): SkillParseResult {
  if (text.length > MAX_SKILL_CHARS) return fail("SKILL.md is longer than 60,000 characters");
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const first = readLine(source, 0);
  if (first.line.trimEnd() !== "---") return fail("SKILL.md must start with --- frontmatter");
  const frontmatter: string[] = [];
  let pos = first.next;
  let closed = false;
  while (pos <= source.length) {
    const current = readLine(source, pos);
    if (current.line.trimEnd() === "---") {
      pos = current.next;
      closed = true;
      break;
    }
    frontmatter.push(current.line);
    if (current.next >= source.length) break;
    pos = current.next;
  }
  if (!closed) return fail("frontmatter is missing its closing ---");
  const body = trimBlankLines(source.slice(pos));

  const grouped = extractBlocks(frontmatter);
  if (grouped.error !== undefined) return fail(grouped.error);
  const blocks = grouped.blocks!;
  const seen = new Set<string>();
  for (const block of blocks) {
    if (!KNOWN_KEYS.has(block.key)) continue;
    if (seen.has(block.key)) return fail(`duplicate key "${block.key}"`);
    seen.add(block.key);
  }

  let name = "";
  let description = "";
  let allowedTools: string[] = [];
  let requiresTools: string[] = [];
  let paths: string[] = [];
  let manualOnly = false;
  let argumentHint: string | undefined;

  for (const block of blocks) {
    if (!KNOWN_KEYS.has(block.key)) continue;
    if (block.key === "name" || block.key === "description" || block.key === "argument-hint") {
      const parsed = parseScalarField(block);
      if (parsed.error !== undefined) return fail(`${block.key}: ${parsed.error}`);
      if (block.key === "name") name = parsed.value!.trim();
      else if (block.key === "description") description = cleanDescription(parsed.value!);
      else argumentHint = parsed.value!;
      continue;
    }
    if (block.key === "disable-model-invocation") {
      const parsed = parseScalarField(block);
      if (parsed.error !== undefined) return fail(`disable-model-invocation: ${parsed.error}`);
      const value = parsed.value!.trim().toLowerCase();
      if (value === "true") manualOnly = true;
      else if (value === "false") manualOnly = false;
      else return fail("disable-model-invocation must be true or false");
      continue;
    }
    if (block.key === "allowed-tools" || block.key === "paths") {
      const parsed = parseListField(block.inline, block.lines);
      if (parsed.error !== undefined) return fail(`${block.key}: ${parsed.error}`);
      if (block.key === "allowed-tools") allowedTools = parsed.value!;
      else paths = parsed.value!;
      continue;
    }
    if (block.key === "metadata") {
      const clean = stripComment(block.inline).trim();
      if (clean !== "" && clean !== "{}") return fail("metadata must be a map");
      if (clean === "{}") continue;
      const parsed = parseMetadata(block.lines);
      if (parsed.error !== undefined) return fail(parsed.error);
      requiresTools = parsed.value!;
    }
  }

  if (name === "") return fail("frontmatter: name is required");
  if (name.length > 64) return fail("frontmatter: name is longer than 64 characters");
  if (!NAME_RE.test(name)) return fail("frontmatter: name must use lowercase letters, digits and single hyphens");
  if (name !== folderName) return fail(`frontmatter: name "${name}" must match its folder "${folderName}"`);
  if (description === "") return fail("frontmatter: description is required");

  const parsed: ParsedSkill = {
    name,
    description,
    body,
    raw: text,
    allowedTools,
    requiresTools,
    paths,
    manualOnly,
  };
  if (argumentHint !== undefined) parsed.argumentHint = argumentHint;
  return parsed;
}
