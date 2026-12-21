import { isAbsolute, relative } from "node:path";
import {
  POWERSHELL_ENCODED_ALIASES,
  POWERSHELL_ENCODED_PARAMS,
  POWERSHELL_EXES,
} from "../../tools/run_cmd/keystore-tables.ts";
import { POSIX_SHELLS, shellInlineScript, unwrapOnce } from "../../tools/run_cmd/keystore-unwrap.ts";
import { parseCommand } from "../../tools/run_cmd/parse.ts";
import { matchPowerShellParam } from "../../tools/run_cmd/powershell-flags.ts";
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
  /(?:^|[\s;&|(])(?:"?(?:[^\s;&|("]*[/\\])?(?:bun|node|deno)(?:\.exe)?"?\s+(?:[^;&|]*\s)?(?:-e|-p|--eval(?:=|\s)|--print(?:=|\s)|eval(?=\s))|"?(?:[^\s;&|("]*[/\\])?(?:python[\d.]*|py|ruby|perl|lua)(?:\.exe)?"?\s+(?:[^;&|]*\s)?-[A-Za-z]*[ecE]|"?(?:[^\s;&|("]*[/\\])?php(?:\.exe)?"?\s+(?:[^;&|]*\s)?-r|"?(?:[^\s;&|("]*[/\\])?(?:sh|bash|zsh|dash|ksh|fish)(?:\.exe)?"?\s+(?:[^;&|]*\s)?(?:-[A-Za-z]*c[A-Za-z]*|--command(?:=|\s))|"?(?:[^\s;&|("]*[/\\])?cmd(?:\.exe)?"?\s+(?:[^;&|]*\s)?\/[ck]|"?(?:[^\s;&|("]*[/\\])?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:[^;&|]*\s)?[/-](?:c|command|ec|ea|e\w*))/i;

const NODE_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--preload",
  "--loader",
  "--import",
  "--env-file",
  "--conditions",
  "-C",
  "--config",
  "--tsconfig",
  "--cwd",
  "--watch-path",
  "--inspect",
  "--inspect-brk",
  "--max-old-space-size",
]);
const PYTHON_VALUE_FLAGS = new Set(["-W", "-X", "--check-hash-based-pycs"]);
const RUBY_VALUE_FLAGS = new Set(["-r", "-I", "-C", "-E", "-F", "-0", "-x", "-K"]);
const PERL_VALUE_FLAGS = new Set(["-I", "-M", "-m", "-C", "-F", "-x"]);
const PHP_VALUE_FLAGS = new Set(["-c", "-d", "-z", "-f", "-S", "-t"]);
const LUA_VALUE_FLAGS = new Set(["-l"]);

function isPowerShellEncodedFlag(a: string): boolean {
  if (!/^[/-]/.test(a)) return false;
  const flag = a.replace(/^[/-]+/, "").split(/[:=]/, 1)[0]!.toLowerCase();
  if (POWERSHELL_ENCODED_ALIASES.has(flag)) return true;
  return flag.startsWith("e") && POWERSHELL_ENCODED_PARAMS.some((p) => p.startsWith(flag));
}

function hasShortInlineFlag(a: string, chars: string): boolean {
  if (!a.startsWith("-") || a.startsWith("--") || a.length < 2) return false;
  return chars.includes(a[1]!) || new RegExp(`^-[A-Za-z]*[${chars}]`).test(a);
}

function isInlineInterpreterStage(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  const exe = exeBaseOf(argv[0]!);
  const rest = argv.slice(1);
  if (POSIX_SHELLS.has(exe) || exe === "cmd") return shellInlineScript(argv) !== null;
  if (POWERSHELL_EXES.has(exe)) {
    if (shellInlineScript(argv) !== null) return true;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (!/^[/-]/.test(a)) break;
      if (isPowerShellEncodedFlag(a)) return true;
      const flag = a.replace(/^[/-]+/, "").split(/[:=]/, 1)[0]!.toLowerCase();
      const param = matchPowerShellParam(flag);
      if (param?.name === "file") return false;
      if (param?.takesValue && !/[:=]/.test(a)) i++;
    }
    return false;
  }
  if (exe === "node" || exe === "bun" || exe === "deno") {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--") break;
      if (a === "-e" || a === "--eval" || a.startsWith("--eval=") || a === "-p" || a === "--print" || a.startsWith("--print=")) {
        return true;
      }
      if (a.startsWith("-") && !a.startsWith("--") && a.length > 2 && (a[1] === "e" || a[1] === "p")) return true;
      if (NODE_VALUE_FLAGS.has(a)) { i++; continue; }
      if (a.startsWith("-") && a.length > 1) continue;
      return exe === "deno" && a === "eval";
    }
    return false;
  }
  if (exe === "python" || exe === "py" || /^python3(\.\d+)?$/.test(exe)) {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--" || a === "-m") break;
      if (PYTHON_VALUE_FLAGS.has(a)) { i++; continue; }
      if (a.length > 2 && PYTHON_VALUE_FLAGS.has(a.slice(0, 2))) continue;
      if (a === "-c" || (a.startsWith("-c") && a.length > 2) || /^-[A-Za-z]*c/.test(a)) return true;
      if (a.startsWith("-") && a.length > 1) continue;
      break;
    }
    return false;
  }
  const table: Record<string, { inline: string; valueFlags: Set<string> }> = {
    ruby: { inline: "e", valueFlags: RUBY_VALUE_FLAGS },
    perl: { inline: "eE", valueFlags: PERL_VALUE_FLAGS },
    php: { inline: "r", valueFlags: PHP_VALUE_FLAGS },
    lua: { inline: "e", valueFlags: LUA_VALUE_FLAGS },
  };
  const spec = table[exe];
  if (!spec) return false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--") break;
    if (spec.valueFlags.has(a)) { i++; continue; }
    if (a.length > 2 && spec.valueFlags.has(a.slice(0, 2))) continue;
    if (hasShortInlineFlag(a, spec.inline)) return true;
    if (a.startsWith("-") && a.length > 1) continue;
    break;
  }
  return false;
}

function unwrapForInlineCheck(argv: readonly string[]): readonly string[] | null {
  const exe = exeBaseOf(argv[0] ?? "");
  const rest = argv.slice(1);
  if (exe === "command") {
    let i = 0;
    while (i < rest.length) {
      const a = rest[i]!;
      if (a === "--") { i++; break; }
      if (/^-[p]*[vV]/.test(a)) return null;
      if (a.startsWith("-") && a.length > 1) { i++; continue; }
      break;
    }
    return i < rest.length ? rest.slice(i) : null;
  }
  if (exe === "exec" || exe === "nohup") {
    let i = 0;
    while (i < rest.length) {
      const a = rest[i]!;
      if (a === "--") { i++; break; }
      if (exe === "exec" && a === "-a") { i += 2; continue; }
      if (a.startsWith("-") && a.length > 1) { i++; continue; }
      break;
    }
    return i < rest.length ? rest.slice(i) : null;
  }
  const next = unwrapOnce(argv);
  return next && next.length > 0 ? next : null;
}

function stageUsesInlineCode(rawArgv: readonly string[]): boolean {
  let cur: readonly string[] | null = rawArgv;
  for (let depth = 0; depth < 8 && cur !== null; depth++) {
    if (isInlineInterpreterStage(cur)) return true;
    cur = unwrapForInlineCheck(cur);
  }
  return false;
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
