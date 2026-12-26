import { matchPowerShellParam } from "./powershell-flags.ts";
import { POWERSHELL_EXES, WRAPPER_EXES } from "./keystore-tables.ts";
import { exeBaseOf } from "./table.ts";
import { runnerScript, unwrapPackageRunnerDirect } from "./unwrap-runners.ts";
import {
  ENV_LONG_VALUE_FLAGS,
  ENV_SHORT_VALUE_FLAGS,
  MAX_UNWRAP_DEPTH,
  MAX_UNWRAP_VISITS,
  NU_VALUE_FLAGS,
  PS_EXTRA_ALIASES,
  SCRIPT_VALUE_FLAGS,
  skipFlagged,
  splitScriptStages,
  START_SKIP_FLAGS,
  START_VALUE_FLAGS,
  tokenizeBestEffort,
  WRAPPER_SPECS,
} from "./unwrap-tables.ts";

export { runnerScript };
export const POSIX_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const MAX_ENV_SPLITS = 4;

function isEnvAssignment(a: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(a);
}

function psFlagName(a: string): string {
  return a.replace(/^[/-]+/, "").split(/[:=]/, 1)[0]!.toLowerCase();
}

function psAttachedValue(a: string): string | null {
  const m = /^[/-]+[^:=]+[:=](.+)$/.exec(a);
  return m ? m[1]! : null;
}

export function resolvePowerShellParam(flag: string): { name: string; takesValue: boolean } | null {
  const lower = flag.toLowerCase();
  return PS_EXTRA_ALIASES[lower] ?? matchPowerShellParam(lower);
}

function parseSplitTokens(payload: string): string[] {
  const stages = splitScriptStages(payload);
  if (stages.length > 0) return stages[0]!;
  return tokenizeBestEffort(payload);
}

function unwrapEnv(rest: readonly string[]): string[][] {
  const queue = [...rest];
  let i = 0;
  let splits = 0;
  while (i < queue.length) {
    const a = queue[i]!;
    if (a === "--") {
      i++;
      while (i < queue.length && isEnvAssignment(queue[i]!)) i++;
      break;
    }
    if (a === "--split-string") {
      if (i + 1 >= queue.length || ++splits > MAX_ENV_SPLITS) return [];
      queue.splice(i, 2, ...parseSplitTokens(queue[i + 1]!));
      continue;
    }
    if (a.startsWith("--split-string=")) {
      if (++splits > MAX_ENV_SPLITS) return [];
      queue.splice(i, 1, ...parseSplitTokens(a.slice("--split-string=".length)));
      continue;
    }
    if (a.startsWith("--")) {
      if (a.includes("=")) {
        i++;
        continue;
      }
      if (a === "--help" || a === "--version") return [];
      i += ENV_LONG_VALUE_FLAGS.has(a) ? 2 : 1;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      let spliced = false;
      let consumed = false;
      for (let j = 1; j < a.length; j++) {
        const ch = a[j]!;
        if (ch === "S") {
          if (++splits > MAX_ENV_SPLITS) return [];
          if (j === a.length - 1) {
            if (i + 1 >= queue.length) return [];
            queue.splice(i, 2, ...parseSplitTokens(queue[i + 1]!));
          } else {
            queue.splice(i, 1, ...parseSplitTokens(a.slice(j + 1)));
          }
          spliced = true;
          break;
        }
        if (ENV_SHORT_VALUE_FLAGS.has(ch)) {
          i += j === a.length - 1 ? 2 : 1;
          consumed = true;
          break;
        }
      }
      if (!spliced && !consumed) i++;
      continue;
    }
    if (isEnvAssignment(a)) {
      i++;
      continue;
    }
    break;
  }
  return i < queue.length ? [queue.slice(i)] : [];
}

function unescapeCmdCarets(script: string): string {
  let out = "";
  let double = false;
  for (let i = 0; i < script.length; i++) {
    const c = script[i]!;
    if (c === '"') {
      double = !double;
      out += c;
    } else if (!double && c === "^" && i + 1 < script.length) {
      out += script[++i]!;
    } else {
      out += c;
    }
  }
  return out;
}

export function shellInlineScript(argv: readonly string[]): string | null {
  const exe = exeBaseOf(argv[0] ?? "");
  const rest = argv.slice(1);
  if (exe === "cmd") {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      const m = /^[/-][ck]([\s\S]*)$/i.exec(a);
      if (m) {
        const attached = m[1]!;
        const body = attached.length > 0 ? [attached, ...rest.slice(i + 1)].join(" ") : i + 1 < rest.length ? rest.slice(i + 1).join(" ") : null;
        return body === null ? null : unescapeCmdCarets(body);
      }
      if (!/^[/-]/.test(a)) break;
    }
    return null;
  }
  if (POSIX_SHELLS.has(exe)) {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--") break;
      if (a === "-o" || a === "+o" || a === "-O" || a === "+O" || a === "--rcfile" || a === "--init-file") {
        i++;
        continue;
      }
      if (exe === "fish" && a.startsWith("--command=")) return a.slice("--command=".length);
      if (exe === "fish" && (a === "--command" || a === "-C")) {
        if (a === "-C") {
          i++;
          continue;
        }
        return i + 1 < rest.length ? rest[i + 1]! : null;
      }
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a)) return i + 1 < rest.length ? rest[i + 1]! : null;
      if ((a.startsWith("-") || a.startsWith("+")) && a.length > 1) continue;
      break;
    }
    return null;
  }
  if (exe === "nu") {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--") break;
      if (a === "-c" || a === "--commands") return i + 1 < rest.length ? rest[i + 1]! : null;
      if (a.startsWith("--commands=")) return a.slice("--commands=".length);
      if (NU_VALUE_FLAGS.has(a)) {
        i++;
        continue;
      }
      if (a.startsWith("-") && a.length > 1) continue;
      break;
    }
    return null;
  }
  if (POWERSHELL_EXES.has(exe)) {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (!/^[/-]/.test(a)) break;
      const name = psFlagName(a);
      if (name === "help" || name === "h" || name === "?") return null;
      const param = resolvePowerShellParam(name);
      if (param === null) continue;
      if (param.name === "command") {
        const val = psAttachedValue(a);
        if (val !== null) return [val, ...rest.slice(i + 1)].join(" ");
        return i + 1 < rest.length ? rest.slice(i + 1).join(" ") : null;
      }
      if (param.name === "file" || param.name === "encodedcommand" || param.name === "encodedarguments") return null;
      if (param.takesValue && psAttachedValue(a) === null) i++;
    }
    return null;
  }
  return null;
}

function unwrapScriptWrapper(rest: readonly string[], spec: NonNullable<(typeof WRAPPER_SPECS)[string]>): string[][] | null {
  let seenUser = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--") return null;
    if (SCRIPT_VALUE_FLAGS.has(a)) return i + 1 < rest.length ? splitScriptStages(rest[i + 1]!) : [];
    if (a.startsWith("--command=") || a.startsWith("--session-command=")) {
      return splitScriptStages(a.slice(a.indexOf("=") + 1));
    }
    if (a.startsWith("--")) {
      if (spec.long.has(a) && !a.includes("=")) i++;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        if (spec.short.has(a[j]!)) {
          if (j === a.length - 1) i++;
          break;
        }
      }
      continue;
    }
    if (!seenUser) {
      seenUser = true;
      continue;
    }
    break;
  }
  return null;
}

function unwrapWrapper(exe: string, rest: readonly string[]): string[][] {
  const spec = WRAPPER_SPECS[exe];
  if (!spec) return [];
  if (exe === "su") return unwrapScriptWrapper(rest, spec) ?? [];
  if (exe === "runuser") {
    const script = unwrapScriptWrapper(rest, spec);
    if (script !== null) return script;
    const i = skipFlagged(rest, 0, spec);
    return i < rest.length ? [rest.slice(i)] : [];
  }
  if (exe === "sg") {
    let i = skipFlagged(rest, 0, spec);
    if (i < rest.length && !(rest[i]!.startsWith("-") && rest[i]!.length > 1)) i++;
    if (SCRIPT_VALUE_FLAGS.has(rest[i] ?? "")) {
      return i + 1 < rest.length ? splitScriptStages(rest[i + 1]!) : [];
    }
    i = skipFlagged(rest, i, spec);
    return i < rest.length ? [rest.slice(i)] : [];
  }
  if (exe === "chroot") {
    let i = skipFlagged(rest, 0, spec);
    if (i < rest.length) i++;
    return i < rest.length ? [rest.slice(i)] : [];
  }
  const i = skipFlagged(rest, 0, spec);
  return i < rest.length ? [rest.slice(i)] : [];
}

function unwrapCommand(rest: readonly string[]): string[][] {
  let i = 0;
  while (i < rest.length) {
    const a = rest[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (a === "-v" || a === "-V" || /^-[p]*[vV]/.test(a)) return [];
    if (a.startsWith("-") && a.length > 1) {
      i++;
      continue;
    }
    break;
  }
  return i < rest.length ? [rest.slice(i)] : [];
}

function unwrapExec(rest: readonly string[]): string[][] {
  let i = 0;
  while (i < rest.length) {
    const a = rest[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (a === "-a") {
      i += 2;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      i++;
      continue;
    }
    break;
  }
  return i < rest.length ? [rest.slice(i)] : [];
}

const START_PROCESS_VALUE_FLAGS = new Set([
  "workingdirectory", "wd", "verb", "windowstyle", "ws", "credential",
  "redirectstandardoutput", "redirectstandarderror", "redirectstandardinput", "environment", "e",
]);

function unwrapStartProcess(rest: readonly string[]): string[][] {
  let filePath: string | undefined;
  let argList: string | undefined;
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith("-") && a.length > 1) {
      const name = psFlagName(a);
      const val = psAttachedValue(a);
      if (name === "filepath" || name === "fp" || name === "f") filePath = val ?? rest[++i];
      else if (name === "argumentlist" || name === "args" || name === "al" || name === "a") argList = val ?? rest[++i];
      else if (START_PROCESS_VALUE_FLAGS.has(name) && val === null) i++;
    } else {
      pos.push(a);
    }
  }
  const target = filePath ?? pos[0];
  if (!target) return [];
  const rawArgs = argList ?? (filePath === undefined ? pos.slice(1).join(" ") : pos.join(" "));
  return [[target, ...(rawArgs.length > 0 ? tokenizeBestEffort(rawArgs) : [])]];
}

function unwrapInvokeExpr(rest: readonly string[]): string[][] {
  const parts: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith("-") && a.length > 1) {
      const name = psFlagName(a);
      if (name === "command" || name === "c") {
        const val = psAttachedValue(a) ?? rest[++i];
        if (val) parts.push(val);
      }
    } else {
      parts.push(a);
    }
  }
  return parts.length > 0 ? splitScriptStages(parts.join(" ")) : [];
}

function unwrapStart(rest: readonly string[]): string[][] {
  let i = 0;
  while (i < rest.length) {
    const lower = rest[i]!.toLowerCase();
    if (START_SKIP_FLAGS.has(lower) || lower === "/w") {
      i++;
      continue;
    }
    if (START_VALUE_FLAGS.has(lower)) {
      i += 2;
      continue;
    }
    if (lower.startsWith("/d") && lower.length > 2) {
      i++;
      continue;
    }
    if (lower.startsWith("/affinity:") || lower.startsWith("/node:") || lower.startsWith("/machine:")) {
      i++;
      continue;
    }
    break;
  }
  if (i < rest.length && (rest[i]!.length === 0 || /\s/.test(rest[i]!))) i++;
  return i < rest.length ? [rest.slice(i)] : [];
}

export function unwrapDirect(argv: readonly string[]): string[][] {
  if (argv.length === 0) return [];
  const raw0 = argv[0]!;
  const rest = argv.slice(1);
  if (raw0.startsWith("@")) {
    const stripped = raw0.replace(/^@+/, "");
    return stripped.length > 0 ? [[stripped, ...rest]] : rest.length > 0 ? [rest] : [];
  }
  const exe = exeBaseOf(raw0);
  if (exe === "call" || exe === "&") return rest.length > 0 ? [rest] : [];
  if (exe === "start-process" || exe === "saps") return unwrapStartProcess(rest);
  if (exe === "invoke-expression" || exe === "iex") return unwrapInvokeExpr(rest);
  const script = shellInlineScript(argv);
  if (script !== null) return splitScriptStages(script);
  if (exe === "cmd" || exe === "nu" || POSIX_SHELLS.has(exe) || POWERSHELL_EXES.has(exe)) return [];
  const runScript = runnerScript(argv);
  if (runScript !== null) return splitScriptStages(runScript);
  const pkg = unwrapPackageRunnerDirect(exe, rest);
  if (pkg !== null) return pkg;
  if (exe === "command") return unwrapCommand(rest);
  if (exe === "exec") return unwrapExec(rest);
  if (exe === "nohup") {
    let i = 0;
    if (rest[i] === "--help" || rest[i] === "--version") return [];
    if (rest[i] === "--") i++;
    return i < rest.length ? [rest.slice(i)] : [];
  }
  if (exe === "busybox") {
    if (rest.length === 0 || rest[0] === "--help" || rest[0] === "--list" || rest[0] === "--install") return [];
    return [rest.slice(0)];
  }
  if (exe === "env") return unwrapEnv(rest);
  if (exe === "start") return unwrapStart(rest);
  if (exe === "timeout") {
    let i = skipFlagged(rest, 0, WRAPPER_SPECS.timeout!);
    if (i >= rest.length) return [];
    i++;
    return i < rest.length ? [rest.slice(i)] : [];
  }
  if (exe === "time" || exe === "pkexec" || exe === "strace" || exe === "ltrace" || exe === "nice" || exe === "xargs") {
    const i = skipFlagged(rest, 0, WRAPPER_SPECS[exe]!);
    return i < rest.length ? [rest.slice(i)] : [];
  }
  if (WRAPPER_EXES.has(exe)) return unwrapWrapper(exe, rest);
  return [];
}

export function unwrapOnce(argv: readonly string[]): string[] | null {
  const inner = unwrapDirect(argv);
  return inner.length > 0 ? inner[0]! : null;
}

export function wrappedArgvs(argv: readonly string[]): string[][] {
  const out: string[][] = [];
  let visits = 0;
  const walk = (cur: readonly string[], depth: number): void => {
    if (depth >= MAX_UNWRAP_DEPTH || visits >= MAX_UNWRAP_VISITS) return;
    for (const inner of unwrapDirect(cur)) {
      if (inner.length === 0 || visits >= MAX_UNWRAP_VISITS) break;
      if (inner.length === cur.length && inner.every((t, k) => t === cur[k])) continue;
      visits++;
      out.push(inner);
      walk(inner, depth + 1);
    }
  };
  walk(argv, 0);
  return out;
}
