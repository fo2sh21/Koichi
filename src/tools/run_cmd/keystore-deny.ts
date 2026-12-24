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
import { wrappedArgvs } from "./keystore-unwrap.ts";
import { DENO_LONG_VALUE_FLAGS, inlineCodeNeedleHit, inlineCodeOf, isFlagWord, NODE_LONG_VALUE_FLAGS } from "./inline-code.ts";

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

interface PathStat {
  file: boolean;
  size: number;
}

interface ScanCache {
  stats: Map<string, PathStat | null>;
  scans: Map<string, boolean>;
  candidates: Map<string, string | null>;
  scriptScans: Map<string, string[]>;
}

function newScanCache(): ScanCache {
  return { stats: new Map(), scans: new Map(), candidates: new Map(), scriptScans: new Map() };
}

function statPath(abs: string, cache: ScanCache): PathStat | null {
  if (cache.stats.has(abs)) return cache.stats.get(abs)!;
  let result: PathStat | null = null;
  try {
    const st = statSync(abs);
    result = { file: st.isFile(), size: st.size };
  } catch {}
  cache.stats.set(abs, result);
  return result;
}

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

function scanScriptBytes(
  abs: string,
  match: (text: string) => boolean,
  overCap: boolean,
  cache: ScanCache,
  kind: string,
): boolean {
  const key = `${kind}:${overCap ? "over" : "under"}:${abs}`;
  if (cache.scans.has(key)) return cache.scans.get(key)!;
  let result = false;
  const st = statPath(abs, cache);
  if (st === null) {
    result = false;
  } else if (st.size > SCRIPT_SCAN_MAX_BYTES) {
    result = overCap;
  } else {
    try {
      result = match(decodeScriptBytes(readFileSync(abs)));
    } catch {
      result = false;
    }
  }
  cache.scans.set(key, result);
  return result;
}

function powershellScriptMatch(text: string): boolean {
  return POWERSHELL_NEEDLES.some((n) => normalizePowerShellText(text).includes(n));
}

function scriptHasNeedle(path: string, cwdAbs: string | undefined, cache: ScanCache): boolean {
  const abs = isAbsolute(path) || cwdAbs === undefined ? path : resolve(cwdAbs, path);
  for (const candidate of /\.ps1$/i.test(abs) ? [abs] : [abs, abs + ".ps1"]) {
    if (scanScriptBytes(candidate, powershellScriptMatch, true, cache, "powershell")) return true;
    if (statPath(candidate, cache) !== null) return false;
  }
  return false;
}

function isScriptRunner(exe: string): boolean {
  return exe === "python" || exe === "py" || exe === "node" || exe === "bun" || exe === "deno" || /^python3(\.\d+)?$/.test(exe);
}

const PRELOAD_VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "--preload"]);
const PYTHON_LONG_VALUE_FLAGS = new Set(["--check-hash-based-pycs"]);

function scriptCandidate(a: string, cwdAbs: string | undefined, cache: ScanCache): string | null {
  const key = `${cwdAbs ?? ""}\0${a}`;
  if (cache.candidates.has(key)) return cache.candidates.get(key)!;
  let result: string | null = null;
  const abs = isAbsolute(a) || cwdAbs === undefined ? a : resolve(cwdAbs, a);
  if (SCRIPT_EXT.test(a)) {
    result = abs;
  } else if (statPath(abs, cache)?.file) {
    result = abs;
  }
  cache.candidates.set(key, result);
  return result;
}

function interpreterScriptsOf(
  exe: string,
  rest: readonly string[],
  cwdAbs: string | undefined,
  cache: ScanCache,
): string[] {
  if (!isScriptRunner(exe)) return [];
  const scanKey = `${exe}:${JSON.stringify(rest)}`;
  if (cache.scriptScans.has(scanKey)) return cache.scriptScans.get(scanKey)!;
  const isPython = exe === "python" || exe === "py" || /^python3(\.\d+)?$/.test(exe);
  const out: string[] = [];
  let cwd = cwdAbs;
  const take = (value: string | undefined): boolean => {
    const candidate = value === undefined ? null : scriptCandidate(value, cwd, cache);
    if (candidate !== null) out.push(candidate);
    return candidate !== null;
  };
  const preloads: string[] = [];
  const takePreload = (value: string | undefined): void => {
    if (value !== undefined) preloads.push(value);
    take(value);
  };
  let testFiles = false;
  let bunSubcommand = false;
  let bunPackage = false;
  let inlineMode = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--") {
      if (inlineMode) {
        cache.scriptScans.set(scanKey, out);
        return out;
      }
      if (testFiles) {
        for (let k = i + 1; k < rest.length; k++) take(rest[k]);
      } else {
        take(rest[i + 1]);
      }
      cache.scriptScans.set(scanKey, out);
      return out;
    }
    if (a === "-") {
      cache.scriptScans.set(scanKey, out);
      return out;
    }
    if (!a.startsWith("-")) {
      if (exe === "deno" && a === "eval") {
        cache.scriptScans.set(scanKey, out);
        return out;
      }
      if (inlineMode) continue;
      if (bunPackage) {
        bunPackage = false;
        continue;
      }
      if (exe === "bun" && !bunSubcommand) {
        bunSubcommand = true;
        if (a === "x") {
          bunPackage = true;
          continue;
        }
        if (a === "test") {
          testFiles = true;
          continue;
        }
        if (a === "run") continue;
      }
      if (testFiles) {
        take(a);
        continue;
      }
      if (take(a)) {
        cache.scriptScans.set(scanKey, out);
        return out;
      }
      continue;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (name === "--eval" || name === "--print") {
        inlineMode = true;
        if (eq < 0 && !isFlagWord(rest[i + 1])) i++;
        continue;
      }
      if (name === "--cwd") {
        const dir = eq < 0 ? rest[i + 1] : a.slice(eq + 1);
        if (eq < 0) i++;
        if (dir !== undefined && dir.length > 0) {
          cwd = isAbsolute(dir) ? dir : cwd === undefined ? resolve(dir) : resolve(cwd, dir);
          for (const p of preloads) take(p);
        }
        continue;
      }
      if (eq >= 0) {
        if (PRELOAD_VALUE_FLAGS.has(name)) takePreload(a.slice(eq + 1));
        continue;
      }
      if (PRELOAD_VALUE_FLAGS.has(name)) {
        takePreload(rest[i + 1]);
        i++;
        continue;
      }
      if (name === "--test") {
        testFiles = true;
        continue;
      }
      const valueFlags = isPython ? PYTHON_LONG_VALUE_FLAGS : exe === "deno" ? DENO_LONG_VALUE_FLAGS : NODE_LONG_VALUE_FLAGS;
      if (valueFlags.has(name)) i++;
      continue;
    }
    if (isPython) {
      let consumedNext = false;
      for (let j = 1; j < a.length; j++) {
        const ch = a[j]!;
        if (ch === "c" || ch === "m") {
          cache.scriptScans.set(scanKey, out);
          return out;
        }
        if (ch === "W" || ch === "X") {
          if (j === a.length - 1) consumedNext = true;
          break;
        }
      }
      if (consumedNext) i++;
      continue;
    }
    if (exe === "deno") {
      for (let j = 1; j < a.length; j++) {
        if (a[j] === "c") {
          if (j === a.length - 1) i++;
          break;
        }
      }
      continue;
    }
    let consumedNext = false;
    for (let j = 1; j < a.length; j++) {
      const ch = a[j]!;
      if (ch === "e" || ch === "p") {
        inlineMode = true;
        if (j === a.length - 1 && !isFlagWord(rest[i + 1])) i++;
        break;
      }
      if (ch === "r") {
        if (j === a.length - 1) {
          takePreload(rest[i + 1]);
          consumedNext = true;
        } else {
          takePreload(a.slice(j + 1));
        }
        break;
      }
      if (ch === "C") {
        if (j === a.length - 1) consumedNext = true;
        break;
      }
    }
    if (consumedNext) i++;
  }
  cache.scriptScans.set(scanKey, out);
  return out;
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

function keystoreDenyDirect(argv: readonly string[], cwdAbs: string | undefined, cache: ScanCache): string | null {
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
    if (script !== null && scriptHasNeedle(script, cwdAbs, cache)) return KEYSTORE_REASON;
    const invoked = powershellCallScriptPath(rest);
    if (invoked !== null && scriptHasNeedle(invoked, cwdAbs, cache)) return KEYSTORE_REASON;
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
  for (const scriptArg of interpreterScriptsOf(exe, rest, cwdAbs, cache)) {
    const abs = isAbsolute(scriptArg) || cwdAbs === undefined ? scriptArg : resolve(cwdAbs, scriptArg);
    if (scanScriptBytes(abs, inlineCodeNeedleHit, false, cache, "inline")) return KEYSTORE_REASON;
  }
  return null;
}

export function keystoreDenyReason(argv: readonly string[], cwdAbs?: string): string | null {
  const cache = newScanCache();
  for (const candidate of [argv, ...wrappedArgvs(argv)]) {
    const reason = keystoreDenyDirect(candidate, cwdAbs, cache);
    if (reason !== null) return reason;
  }
  return null;
}

/** Script files a node, bun, deno, python or PowerShell command would run or preload. */
export function interpreterScriptFiles(argv: readonly string[], cwdAbs: string): string[] {
  const exe = exeBaseOf(argv[0] ?? "");
  const rest = argv.slice(1);
  if (!POWERSHELL_EXES.has(exe)) return interpreterScriptsOf(exe, rest, cwdAbs, newScanCache());
  const script = powershellCallScriptPath(rest) ?? powershellScriptPath(rest);
  return script !== null && /\.ps1$/i.test(script) ? [script] : [];
}
