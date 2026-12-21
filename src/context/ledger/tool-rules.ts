import { isAbsolute, relative } from "node:path";
import { extractImperatives } from "./extract.ts";

export const TOOL_RULES_PER_RESULT = 10;

const UNTRUSTED_SEGMENTS = new Set([
  "vendor",
  "node_modules",
  "third_party",
  "third-party",
  "bower_components",
  ".git",
  "external",
]);

export function isTrustedRulePath(projectRoot: string, abs: string): boolean {
  const rel = relative(projectRoot, abs);
  const segments = rel.toLowerCase().split(/[/\\]/);
  if (rel === "" || isAbsolute(rel) || segments[0] === "..") return false;
  return !segments.some((s) => UNTRUSTED_SEGMENTS.has(s));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const THIRD_PARTY_PATTERN = new RegExp(
  `(?:^|[\\s"'/\\\\])(?:${[...UNTRUSTED_SEGMENTS].map(escapeRegExp).join("|")})(?=[\\s"'/\\\\]|$)`,
);

const INLINE_CODE_PATTERN =
  /(?:^|[\s;&|(])(?:[^\s;&|(]*[/\\])?(?:bun|node|deno|python[\d.]*|py|ruby|perl|php|lua|sh|bash|zsh|dash|ksh|fish|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+(?:-e|-c|-r|-p|--eval|--print|--command|eval|\/c|\/k|-command|-encodedcommand)(?=[\s"';&|)]|$)/i;

export function commandNamesThirdParty(command: string): boolean {
  return INLINE_CODE_PATTERN.test(command) || THIRD_PARTY_PATTERN.test(command.toLowerCase());
}

export interface ToolOutputRulesInput {
  toolName: string;
  args: unknown;
  output: unknown;
  abs?: string;
  projectRoot: string;
  effectClass?: string;
  external: boolean;
}

function stringField(output: unknown, key: string): string | null {
  if (typeof output !== "object" || output === null) return null;
  const v = (output as Record<string, unknown>)[key];
  return typeof v === "string" ? v : null;
}

export function toolOutputRules(input: ToolOutputRulesInput): { path: string; rules: string[] } | null {
  if (input.external) return null;
  if (input.toolName === "read_file") {
    if (!input.abs || !isTrustedRulePath(input.projectRoot, input.abs)) return null;
    const text = stringField(input.output, "content");
    if (text === null) return null;
    const rules = extractImperatives(text, TOOL_RULES_PER_RESULT);
    if (rules.length === 0) return null;
    return { path: relative(input.projectRoot, input.abs).replace(/\\/g, "/"), rules };
  }
  if (input.toolName === "run_cmd") {
    if (input.effectClass === "network_call" || input.effectClass === "external_service") return null;
    const command =
      typeof input.args === "object" && input.args !== null
        ? (input.args as Record<string, unknown>).command
        : undefined;
    if (typeof command !== "string" || command.length === 0) return null;
    if (commandNamesThirdParty(command)) return null;
    const text = stringField(input.output, "output");
    if (text === null) return null;
    const rules = extractImperatives(text, TOOL_RULES_PER_RESULT);
    if (rules.length === 0) return null;
    return { path: `run_cmd: ${command}`.slice(0, 80), rules };
  }
  return null;
}
