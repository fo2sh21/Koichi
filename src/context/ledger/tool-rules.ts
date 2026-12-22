import { isAbsolute, relative } from "node:path";
import {
  POWERSHELL_ENCODED_ALIASES,
  POWERSHELL_ENCODED_PARAMS,
  POWERSHELL_EXES,
} from "../../tools/run_cmd/keystore-tables.ts";
import {
  POSIX_SHELLS,
  resolvePowerShellParam,
  runnerScript,
  shellInlineScript,
  wrappedArgvs,
} from "../../tools/run_cmd/keystore-unwrap.ts";
import { inlineCodeOf } from "../../tools/run_cmd/inline-code.ts";
import { parseCommand } from "../../tools/run_cmd/parse.ts";
import { exeBaseOf } from "../../tools/run_cmd/table.ts";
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

const INLINE_CODE_FALLBACK =
  /(?:^|[\s;&|(])(?:"?(?:[^\s;&|("]*[/\\])?(?:bun|node|deno)(?:\.exe)?"?\s+(?:[^;&|]*\s)?(?:-e|-p|--eval(?:=|\s)|--print(?:=|\s)|eval(?=\s))|"?(?:[^\s;&|("]*[/\\])?(?:python[\d.]*|pypy3?|py|ruby|perl|lua)(?:\.exe)?"?\s+(?:[^;&|]*\s)?-[A-Za-z]*[ecE]|"?(?:[^\s;&|("]*[/\\])?php(?:\.exe)?"?\s+(?:[^;&|]*\s)?-r|"?(?:[^\s;&|("]*[/\\])?osascript"?\s+(?:[^;&|]*\s)?-e|"?(?:[^\s;&|("]*[/\\])?(?:sh|bash|zsh|dash|ksh|fish|nu)(?:\.exe)?"?\s+(?:[^;&|]*\s)?(?:-[A-Za-z]*c[A-Za-z]*|--commands?(?:=|\s))|"?(?:[^\s;&|("]*[/\\])?cmd(?:\.exe)?"?\s+(?:[^;&|]*\s)?\/[ck]|"?(?:[^\s;&|("]*[/\\])?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:[^;&|]*\s)?[/-](?:c|command|ec|ea|e\w*))/i;

function isPowerShellEncodedFlag(a: string): boolean {
  if (!/^[/-]/.test(a)) return false;
  const flag = a.replace(/^[/-]+/, "").split(/[:=]/, 1)[0]!.toLowerCase();
  if (POWERSHELL_ENCODED_ALIASES.has(flag)) return true;
  return flag.startsWith("e") && POWERSHELL_ENCODED_PARAMS.some((p) => p.startsWith(flag));
}

function isInlineInterpreterStage(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  const exe = exeBaseOf(argv[0]!);
  const rest = argv.slice(1);
  if (POSIX_SHELLS.has(exe) || exe === "cmd" || exe === "nu") return shellInlineScript(argv) !== null;
  if (runnerScript(argv) !== null) return true;
  if (POWERSHELL_EXES.has(exe)) {
    if (shellInlineScript(argv) !== null) return true;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (!/^[/-]/.test(a)) break;
      if (isPowerShellEncodedFlag(a)) return true;
      const flag = a.replace(/^[/-]+/, "").split(/[:=]/, 1)[0]!.toLowerCase();
      const param = resolvePowerShellParam(flag);
      if (param?.name === "file") return false;
      if (param?.takesValue && !/[:=]/.test(a)) i++;
    }
    return false;
  }
  return inlineCodeOf(exe, rest) !== null;
}

function stageUsesInlineCode(rawArgv: readonly string[]): boolean {
  return [rawArgv, ...wrappedArgvs(rawArgv)].some(isInlineInterpreterStage);
}

export function commandNamesThirdParty(command: string): boolean {
  if (THIRD_PARTY_PATTERN.test(command.toLowerCase())) return true;
  const parsed = parseCommand(command);
  if (!parsed.ok) return INLINE_CODE_FALLBACK.test(command);
  return parsed.chain.stages.some((s) => stageUsesInlineCode(s.argv));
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
