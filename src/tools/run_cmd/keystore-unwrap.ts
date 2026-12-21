import { parseCommand } from "./parse.ts";
import { matchPowerShellParam } from "./powershell-flags.ts";
import { exeBaseOf } from "./table.ts";
import {
  POWERSHELL_EXES,
  SCRIPT_FLAGS,
  START_SKIP_FLAGS,
  STRACE_VALUE_FLAGS,
  WRAPPER_EXES,
  WRAPPER_VALUE_FLAGS,
  XARGS_VALUE_FLAGS,
} from "./keystore-tables.ts";

export const POSIX_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const ENV_VALUE_FLAGS = new Set([
  "-u",
  "--unset",
  "-C",
  "--chdir",
  "-a",
  "--argv0",
  "--block-signal",
  "--default-signal",
  "--ignore-signal",
]);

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

function parseSplitTokens(payload: string): string[] {
  const parsed = parseCommand(payload);
  if (parsed.ok && parsed.chain.stages.length > 0) return parsed.chain.stages[0]!.argv;
  return payload.split(/\s+/).filter((t) => t.length > 0);
}

function unwrapEnv(rest: readonly string[]): string[] | null {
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
    if (a === "-S" || a === "--split-string" || /^-[A-Za-z]+S$/.test(a)) {
      if (i + 1 >= queue.length || ++splits > 4) return null;
      queue.splice(i, 2, ...parseSplitTokens(queue[i + 1]!));
      continue;
    }
    if (a.startsWith("--split-string=")) {
      if (++splits > 4) return null;
      queue.splice(i, 1, ...parseSplitTokens(a.slice("--split-string=".length)));
      continue;
    }
    if (a.startsWith("-S") && a.length > 2) {
      if (++splits > 4) return null;
      queue.splice(i, 1, ...parseSplitTokens(a.slice(2)));
      continue;
    }
    if (a.startsWith("--") && a.includes("=")) {
      i++;
      continue;
    }
    if (ENV_VALUE_FLAGS.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      i++;
      continue;
    }
    if (isEnvAssignment(a)) {
      i++;
      continue;
    }
    break;
  }
  return i < queue.length ? queue.slice(i) : null;
}

export function shellInlineScript(argv: readonly string[]): string | null {
  const exe = exeBaseOf(argv[0] ?? "");
  const rest = argv.slice(1);
  if (exe === "cmd") {
    const at = rest.findIndex((a) => /^[/-][ck]$/i.test(a));
    if (at < 0 || at + 1 >= rest.length) return null;
    return rest.slice(at + 1).join(" ");
  }
  if (POSIX_SHELLS.has(exe)) {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--") break;
      if (a === "-o" || a === "+o") {
        i++;
        continue;
      }
      if (exe === "fish" && a.startsWith("--command=")) return a.slice("--command=".length);
      if (exe === "fish" && a === "--command") return i + 1 < rest.length ? rest[i + 1]! : null;
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a)) return i + 1 < rest.length ? rest[i + 1]! : null;
      if ((a.startsWith("-") || a.startsWith("+")) && a.length > 1) continue;
      break;
    }
    return null;
  }
  if (POWERSHELL_EXES.has(exe)) {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (!/^[/-]/.test(a)) break;
      const param = matchPowerShellParam(psFlagName(a));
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

function splitInlineScript(tail: readonly string[]): string[] {
  if (tail.length === 1 && /\s/.test(tail[0]!)) {
    return tail[0]!.split(/\s+/).filter((t) => t.length > 0);
  }
  return [...tail];
}

function isFlagToken(a: string): boolean {
  return a.startsWith("-") && a.length > 1;
}

function skipWrapperFlags(rest: readonly string[], from: number): number {
  let i = from;
  while (i < rest.length) {
    const a = rest[i]!;
    if (a === "--") return i + 1;
    if (a === "-") {
      i++;
      continue;
    }
    if (a.startsWith("--")) {
      if (a.includes("=")) {
        i++;
        continue;
      }
      if (WRAPPER_VALUE_FLAGS.has(a)) i += 2;
      else i++;
      continue;
    }
    if (isFlagToken(a)) {
      if (WRAPPER_VALUE_FLAGS.has(a)) i += 2;
      else i++;
      continue;
    }
    break;
  }
  return i;
}

function skipStraceFlags(rest: readonly string[], from: number): number {
  let i = from;
  while (i < rest.length) {
    const a = rest[i]!;
    if (a === "--") return i + 1;
    if (a === "-") {
      i++;
      continue;
    }
    if (a.startsWith("--")) {
      if (a.includes("=")) {
        i++;
        continue;
      }
      if (STRACE_VALUE_FLAGS.has(a)) i += 2;
      else i++;
      continue;
    }
    if (isFlagToken(a)) {
      if (STRACE_VALUE_FLAGS.has(a)) {
        i += 2;
        continue;
      }
      if (STRACE_VALUE_FLAGS.has(a.slice(0, 2))) {
        i++;
        continue;
      }
      i++;
      continue;
    }
    break;
  }
  return i;
}

function unwrapWrapper(exe: string, rest: readonly string[]): string[] | null {
  if (exe === "su") {
    for (let i = 0; i < rest.length; i++) {
      if (SCRIPT_FLAGS.has(rest[i]!)) return splitInlineScript(rest.slice(i + 1));
    }
    return null;
  }
  if (exe === "runuser") {
    const tail = rest.slice(skipWrapperFlags(rest, 0));
    for (let k = 0; k < tail.length; k++) {
      if (SCRIPT_FLAGS.has(tail[k]!)) return splitInlineScript(tail.slice(k + 1));
    }
    return tail.length > 0 ? [...tail] : null;
  }
  if (exe === "sg") {
    let i = skipWrapperFlags(rest, 0);
    if (i < rest.length && !isFlagToken(rest[i]!)) i++;
    if (SCRIPT_FLAGS.has(rest[i] ?? "")) return splitInlineScript(rest.slice(i + 1));
    i = skipWrapperFlags(rest, i);
    return i < rest.length ? [...rest.slice(i)] : null;
  }
  if (exe === "chroot") {
    let i = skipWrapperFlags(rest, 0);
    if (i < rest.length) i++;
    return i < rest.length ? [...rest.slice(i)] : null;
  }
  const i = skipWrapperFlags(rest, 0);
  return i < rest.length ? [...rest.slice(i)] : null;
}

export function unwrapOnce(argv: readonly string[]): string[] | null {
  const exe = exeBaseOf(argv[0] ?? "");
  const rest = argv.slice(1);
  const script = shellInlineScript(argv);
  if (script !== null) return script.length > 0 ? splitInlineScript([script]) : null;
  if (exe === "cmd" || POSIX_SHELLS.has(exe) || POWERSHELL_EXES.has(exe)) return null;
  if (exe === "busybox") {
    return rest.length > 0 ? [...rest] : null;
  }
  if (exe === "time") {
    let i = 0;
    while (i < rest.length) {
      const a = rest[i]!;
      if (a === "--") {
        i++;
        break;
      }
      if (a === "-f" || a === "--format" || a === "-o" || a === "--output") {
        i += 2;
        continue;
      }
      if (a.startsWith("-") && a.length > 1) {
        i++;
        continue;
      }
      break;
    }
    return i < rest.length ? [...rest.slice(i)] : null;
  }
  if (exe === "pkexec") {
    const i = skipWrapperFlags(rest, 0);
    return i < rest.length ? [...rest.slice(i)] : null;
  }
  if (exe === "strace" || exe === "ltrace") {
    const i = skipStraceFlags(rest, 0);
    return i < rest.length ? [...rest.slice(i)] : null;
  }
  if (exe === "start") {
    let i = 0;
    while (i < rest.length && START_SKIP_FLAGS.has(rest[i]!.toLowerCase())) i++;
    if (i < rest.length && (rest[i]!.length === 0 || /\s/.test(rest[i]!))) i++;
    return i < rest.length ? [...rest.slice(i)] : null;
  }
  if (exe === "env") {
    return unwrapEnv(rest);
  }
  if (exe === "nice") {
    let i = 0;
    while (i < rest.length) {
      const a = rest[i]!;
      if (a === "--") {
        i++;
        break;
      }
      if (a === "-n" || a === "--adjustment") {
        i += 2;
        continue;
      }
      if (/^-n\S/.test(a) || a.startsWith("--adjustment=")) {
        i++;
        continue;
      }
      if (a.startsWith("-") && !a.includes("=")) {
        i++;
        continue;
      }
      break;
    }
    return i < rest.length ? [...rest.slice(i)] : null;
  }
  if (exe === "timeout") {
    let i = 0;
    while (i < rest.length) {
      const a = rest[i]!;
      if (a === "--") {
        i++;
        break;
      }
      if (a === "-s" || a === "--signal" || a === "-k" || a === "--kill-after") {
        i += 2;
        continue;
      }
      if (a.startsWith("-") || a.startsWith("/")) {
        i++;
        continue;
      }
      break;
    }
    if (i >= rest.length) return null;
    i++;
    return i < rest.length ? [...rest.slice(i)] : null;
  }
  if (exe === "xargs") {
    let i = 0;
    while (i < rest.length) {
      const a = rest[i]!;
      if (a === "--") {
        i++;
        break;
      }
      if (XARGS_VALUE_FLAGS.has(a)) {
        i += 2;
        continue;
      }
      if (a.startsWith("-") && !a.includes("=")) {
        i++;
        continue;
      }
      break;
    }
    return i < rest.length ? [...rest.slice(i)] : null;
  }
  if (WRAPPER_EXES.has(exe)) return unwrapWrapper(exe, rest);
  return null;
}
