import { exeBaseOf } from "./table.ts";
import {
  CERTUTIL_STORE_FLAGS,
  INLINE_CODE_NEEDLES,
  KEYMGR_NEEDLE,
  KEYSTORE_ALWAYS_EXES,
  KEYSTORE_ARG_EXES,
  POWERSHELL_ENCODED_ALIASES,
  POWERSHELL_ENCODED_PARAMS,
  POWERSHELL_EXES,
  POWERSHELL_FILE_FLAGS,
  POWERSHELL_NEEDLES,
  POWERSHELL_SCRIPT_FLAGS,
  POWERSHELL_VALUE_FLAGS,
  SCRIPT_FLAGS,
  SECRET_SERVICE_EXES,
  SECRET_SERVICE_NEEDLE,
  SECRET_TOOL_READ_SUBCOMMANDS,
  SECURITY_READ_SUBCOMMANDS,
  START_SKIP_FLAGS,
  STRACE_VALUE_FLAGS,
  WRAPPER_EXES,
  WRAPPER_VALUE_FLAGS,
  XARGS_VALUE_FLAGS,
} from "./keystore-tables.ts";

export const KEYSTORE_REASON = "run_cmd may not read the OS keystore";

function isEncodedFlag(flag: string): boolean {
  if (POWERSHELL_ENCODED_ALIASES.has(flag)) return true;
  return flag.startsWith("e") && POWERSHELL_ENCODED_PARAMS.some((p) => p.startsWith(flag));
}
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

function unwrapOnce(argv: readonly string[]): string[] | null {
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

function powershellEncoded(rest: readonly string[]): boolean {
  return rest.some((a) => {
    if (!/^[/-]/.test(a)) return false;
    const flag = a.replace(/^[/-]+/, "").split(/[:=]/, 1)[0]!.toLowerCase();
    return isEncodedFlag(flag);
  });
}

function powershellStdinScript(rest: readonly string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!/^[/-]/.test(a)) continue;
    const flag = a.replace(/^[/-]+/, "").split(/[:=]/, 1)[0]!.toLowerCase();
    if (POWERSHELL_SCRIPT_FLAGS.has(flag) && rest[i + 1] === "-") return true;
  }
  return false;
}

function powershellFileScript(rest: readonly string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!/^[/-]/.test(a)) continue;
    const flag = a.replace(/^[/-]+/, "").split(/[:=]/, 1)[0]!.toLowerCase();
    if (POWERSHELL_FILE_FLAGS.has(flag)) return true;
  }
  return false;
}

function looksLikeScriptPath(a: string): boolean {
  if (a === "-") return false;
  return /\.(ps1|psm1|psd1)$/i.test(a) || a.includes("/") || a.includes("\\");
}

function powershellBareScriptPath(rest: readonly string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!/^[/-]/.test(a)) return looksLikeScriptPath(a);
    const flag = a.replace(/^[/-]+/, "").split(/[:=]/, 1)[0]!.toLowerCase();
    if (flag === "command" || flag === "c") return false;
    if (POWERSHELL_VALUE_FLAGS.has(flag) && !a.includes(":") && !a.includes("=")) i++;
  }
  return false;
}

function normalizePowerShellText(s: string): string {
  return s.replace(/`/g, "").replace(/['"]/g, "").replace(/\+/g, "").toLowerCase();
}

function powershellExeMentioned(raw: string): boolean {
  return /(^|[^a-z0-9_])(powershell|pwsh)(\.exe)?($|[^a-z0-9_])/.test(raw);
}

export function keystoreRawDenyReason(command: string): string | null {
  const text = normalizePowerShellText(command);
  if (!powershellExeMentioned(text)) return null;
  if (POWERSHELL_NEEDLES.some((n) => text.includes(n))) return KEYSTORE_REASON;
  return null;
}

function inlineCodeOf(exe: string, rest: readonly string[]): string | null {
  if (exe === "bun" || exe === "node") {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "-e" || a === "--eval" || a === "-p") return rest.slice(i + 1).join(" ");
      if (a.startsWith("--eval=")) return a.slice("--eval=".length);
    }
    return null;
  }
  if (exe === "deno") {
    if (rest[0] === "eval") return rest.slice(1).join(" ");
    return null;
  }
  if (exe === "python" || exe === "py" || /^python3(\.\d+)?$/.test(exe)) {
    const at = rest.indexOf("-c");
    if (at < 0) return null;
    return rest.slice(at + 1).join(" ");
  }
  if (exe === "ruby" || exe === "perl") {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "-e" || (a.startsWith("-e") && a.length > 2) || (exe === "perl" && (a === "-E" || (a.startsWith("-E") && a.length > 2)))) {
        const head = a.length > 2 ? `${a.slice(2)} ` : "";
        return head + rest.slice(i + 1).join(" ");
      }
    }
    return null;
  }
  return null;
}

function keystoreDenyDirect(argv: readonly string[]): string | null {
  if (argv.length === 0) return null;
  const exe = exeBaseOf(argv[0]!);
  const rest = argv.slice(1);
  if (KEYSTORE_ALWAYS_EXES.has(exe)) return KEYSTORE_REASON;
  if (exe === "cmdkey" && rest.length > 0) return KEYSTORE_REASON;
  if (KEYSTORE_ARG_EXES.has(exe) && rest.length > 0) return KEYSTORE_REASON;
  if (exe === "rundll32" && rest.some((t) => t.toLowerCase().includes(KEYMGR_NEEDLE))) {
    return KEYSTORE_REASON;
  }
  if (exe === "certutil") {
    for (const t of rest) {
      const flag = t.toLowerCase().replace(/^[/-]+/, "").split(/[:=]/, 1)[0]!;
      if (CERTUTIL_STORE_FLAGS.has(flag)) return KEYSTORE_REASON;
    }
    return null;
  }
  if (POWERSHELL_EXES.has(exe)) {
    if (powershellEncoded(rest)) return KEYSTORE_REASON;
    if (powershellStdinScript(rest)) return KEYSTORE_REASON;
    if (powershellFileScript(rest)) return KEYSTORE_REASON;
    if (powershellBareScriptPath(rest)) return KEYSTORE_REASON;
    const text = normalizePowerShellText(rest.join(" "));
    if (POWERSHELL_NEEDLES.some((n) => text.includes(n))) return KEYSTORE_REASON;
    return null;
  }
  if (exe === "security") {
    if (rest.some((t) => SECURITY_READ_SUBCOMMANDS.has(t))) return KEYSTORE_REASON;
    if (rest.includes("find-certificate") && rest.includes("-p")) return KEYSTORE_REASON;
    if (rest.includes("-i")) return KEYSTORE_REASON;
    return null;
  }
  if (exe === "secret-tool") {
    if (rest.some((t) => SECRET_TOOL_READ_SUBCOMMANDS.has(t))) return KEYSTORE_REASON;
    return null;
  }
  if (SECRET_SERVICE_EXES.has(exe) && rest.some((t) => t.toLowerCase().includes(SECRET_SERVICE_NEEDLE))) {
    return KEYSTORE_REASON;
  }
  const code = inlineCodeOf(exe, rest);
  if (code !== null && INLINE_CODE_NEEDLES.some((n) => code.toLowerCase().includes(n))) {
    return KEYSTORE_REASON;
  }
  return null;
}

export function keystoreDenyReason(argv: readonly string[]): string | null {
  let inner: readonly string[] | null = argv;
  for (let depth = 0; depth < 5 && inner !== null; depth++) {
    const reason = keystoreDenyDirect(inner);
    if (reason !== null) return reason;
    inner = unwrapOnce(inner);
  }
  return null;
}
