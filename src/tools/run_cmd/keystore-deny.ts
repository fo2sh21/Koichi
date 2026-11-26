import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { exeBaseOf, SCRIPT_EXT } from "./table.ts";
import {
  CERTUTIL_STORE_FLAGS,
  KEYMGR_NEEDLE,
  KEYSTORE_ALWAYS_EXES,
  KEYSTORE_ARG_EXES,
  POWERSHELL_ENCODED_ALIASES,
  POWERSHELL_ENCODED_PARAMS,
  POWERSHELL_EXES,
  POWERSHELL_NEEDLES,
  SECRET_SERVICE_EXES,
  SECRET_SERVICE_NEEDLE,
  SECRET_TOOL_READ_SUBCOMMANDS,
  SECURITY_READ_SUBCOMMANDS,
} from "./keystore-tables.ts";
import { matchPowerShellParam } from "./powershell-flags.ts";
import { unwrapOnce } from "./keystore-unwrap.ts";
import { inlineCodeNeedleHit, inlineCodeOf as sharedInlineCodeOf } from "./inline-code.ts";

export const KEYSTORE_REASON = "run_cmd may not read the OS keystore";

function isEncodedFlag(flag: string): boolean {
  if (POWERSHELL_ENCODED_ALIASES.has(flag)) return true;
  return flag.startsWith("e") && POWERSHELL_ENCODED_PARAMS.some((p) => p.startsWith(flag));
}

function powershellEncoded(rest: readonly string[]): boolean {
  return rest.some((a) => {
    if (!/^[/-]/.test(a)) return false;
    const flag = a.replace(/^[/-]+/, "").split(/[:=]/, 1)[0]!.toLowerCase();
    return isEncodedFlag(flag);
  });
}

function powershellCallScriptPath(rest: readonly string[]): string | null {
  let at = -1;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("-") && !a.startsWith("/")) continue;
    if (matchPowerShellParam(flagName(a))?.name === "command") {
      at = i;
      break;
    }
  }
  if (at < 0) return null;
  const m = /(?:^|[\s;{}|&])(?:&\s*|\.\s+)(['"]?)([^\s'";|&]+?\.ps1)\1(?:\s|$|;)/i.exec(` ${rest.slice(at + 1).join(" ")} `);
  return m ? m[2]! : null;
}

function powershellStdinScript(rest: readonly string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("-") && !a.startsWith("/")) continue;
    const param = matchPowerShellParam(flagName(a));
    if ((param?.name === "command" || param?.name === "file") && rest[i + 1] === "-") return true;
  }
  return false;
}

function flagName(a: string): string {
  return a.replace(/^[/-]+/, "").split(/[:=]/, 1)[0]!.toLowerCase();
}

function attachedValue(a: string): string | null {
  const m = /^[/-]+[^:=]+[:=](.+)$/.exec(a);
  return m ? m[1]! : null;
}

function powershellScriptPath(rest: readonly string[]): string | null {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith("-") && !a.startsWith("/")) return a === "-" ? null : a;
    const param = matchPowerShellParam(flagName(a));
    if (param === null) continue;
    if (param.name === "command" || param.name === "encodedcommand" || param.name === "encodedarguments") return null;
    if (param.name === "file") return attachedValue(a) ?? rest[i + 1] ?? null;
    if (param.takesValue && attachedValue(a) === null) i++;
  }
  return null;
}

const SCRIPT_SCAN_MAX_BYTES = 1024 * 1024;

function decodeScriptBytes(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = buf.subarray(2, buf.length - (buf.length % 2 === 0 ? 0 : 1));
    const swapped = Buffer.from(body);
    swapped.swap16();
    return swapped.toString("utf16le");
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString("utf8");
  return buf.toString("utf8");
}

function scanScriptBytes(abs: string, match: (text: string) => boolean, overCap = true): boolean {
  try {
    if (statSync(abs).size > SCRIPT_SCAN_MAX_BYTES) return overCap;
  } catch {
    return false;
  }
  try {
    return match(decodeScriptBytes(readFileSync(abs)));
  } catch {
    return false;
  }
}

function powershellScriptMatch(text: string): boolean {
  return POWERSHELL_NEEDLES.some((n) => normalizePowerShellText(text).includes(n));
}

function scriptHasNeedle(path: string, cwdAbs: string | undefined): boolean {
  const abs = isAbsolute(path) || cwdAbs === undefined ? path : resolve(cwdAbs, path);
  for (const candidate of /\.ps1$/i.test(abs) ? [abs] : [abs, abs + ".ps1"]) {
    if (scanScriptBytes(candidate, powershellScriptMatch)) return true;
    try {
      statSync(candidate);
      return false;
    } catch {}
  }
  return false;
}

function isScriptRunner(exe: string): boolean {
  return exe === "python" || exe === "py" || exe === "node" || exe === "bun" || exe === "deno" || /^python3(\.\d+)?$/.test(exe);
}

function interpreterScriptOf(exe: string, rest: readonly string[], cwdAbs: string | undefined): string | null {
  if (!isScriptRunner(exe)) return null;
  let endOfFlags = false;
  for (const a of rest) {
    if (!endOfFlags && a === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && a.startsWith("-") && a.length > 1) continue;
    if (SCRIPT_EXT.test(a)) return a;
    try {
      statSync(isAbsolute(a) || cwdAbs === undefined ? a : resolve(cwdAbs, a));
      return a;
    } catch {}
  }
  return null;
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
  if (exe === "bun" || exe === "node" || exe === "deno" || exe === "python" || exe === "py" || /^python3(\.\d+)?$/.test(exe)) {
    return sharedInlineCodeOf(exe, rest);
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

function keystoreDenyDirect(argv: readonly string[], cwdAbs?: string): string | null {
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
    const script = powershellScriptPath(rest);
    if (script !== null && scriptHasNeedle(script, cwdAbs)) return KEYSTORE_REASON;
    const invoked = powershellCallScriptPath(rest);
    if (invoked !== null && scriptHasNeedle(invoked, cwdAbs)) return KEYSTORE_REASON;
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
  if (code !== null && inlineCodeNeedleHit(code)) {
    return KEYSTORE_REASON;
  }
  const scriptArg = interpreterScriptOf(exe, rest, cwdAbs);
  if (scriptArg !== null) {
    const abs = isAbsolute(scriptArg) || cwdAbs === undefined ? scriptArg : resolve(cwdAbs, scriptArg);
    if (scanScriptBytes(abs, inlineCodeNeedleHit, false)) return KEYSTORE_REASON;
  }
  return null;
}

export function keystoreDenyReason(argv: readonly string[], cwdAbs?: string): string | null {
  let inner: readonly string[] | null = argv;
  for (let depth = 0; depth < 5 && inner !== null; depth++) {
    const reason = keystoreDenyDirect(inner, cwdAbs);
    if (reason !== null) return reason;
    inner = unwrapOnce(inner);
  }
  return null;
}
