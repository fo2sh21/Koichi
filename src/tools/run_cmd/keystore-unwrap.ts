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

function isEnvAssignment(a: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(a);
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
  if (exe === "cmd") {
    const at = rest.findIndex((a) => /^[/-][ck]$/i.test(a));
    if (at < 0 || at + 1 >= rest.length) return null;
    return splitInlineScript(rest.slice(at + 1));
  }
  if (exe === "sh" || exe === "bash") {
    const at = rest.indexOf("-c");
    if (at < 0 || at + 1 >= rest.length) return null;
    return splitInlineScript(rest.slice(at + 1));
  }
  if (POWERSHELL_EXES.has(exe)) {
    const at = rest.findIndex((a) => /^[/-](command|c)$/i.test(a));
    if (at < 0 || at + 1 >= rest.length) return null;
    return splitInlineScript(rest.slice(at + 1));
  }
  if (exe === "busybox") {
    return rest.length > 0 ? [...rest] : null;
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
    let i = 0;
    while (i < rest.length) {
      const a = rest[i]!;
      if (a === "--") {
        i++;
        while (i < rest.length && isEnvAssignment(rest[i]!)) i++;
        break;
      }
      if (a === "-u" || a === "--unset" || a === "-C" || a === "--chdir" || a === "-S" || a === "--split-string") {
        i += 2;
        continue;
      }
      if (a.startsWith("-") && !a.includes("=")) {
        i++;
        continue;
      }
      if (isEnvAssignment(a)) {
        i++;
        continue;
      }
      break;
    }
    return i < rest.length ? [...rest.slice(i)] : null;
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
