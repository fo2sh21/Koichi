import { isAbsolute, resolve } from "node:path";
import { APP_DIR } from "../../core/app-name.ts";
import { defaultStateDir } from "../../core/state-dir.ts";
import { resolveDaemonEndpoint } from "../../daemon/endpoint.ts";
import { exeBaseOf } from "./table.ts";

const KEYSTORE_REASON = "run_cmd may not read the OS keystore";

const KEYSTORE_ALWAYS_EXES = new Set(["kwallet-query", "kwalletcli"]);
const KEYSTORE_ARG_EXES = new Set(["vaultcmd"]);
const POWERSHELL_EXES = new Set(["powershell", "pwsh"]);
const POWERSHELL_NEEDLES = [
  "storedcredential",
  "credentialmanager",
  "get-credential",
  "get-storedcredential",
  "import-clixml",
  "securestring",
  "convertfrom-securestring",
  "passwordvault",
  "windows.security.credentials",
  "credread",
  "credenum",
];
const POWERSHELL_ENCODED_PARAMS = ["encodedcommand", "encodedarguments"];
const POWERSHELL_ENCODED_ALIASES = new Set(["ec", "ea"]);

function isEncodedFlag(flag: string): boolean {
  if (POWERSHELL_ENCODED_ALIASES.has(flag)) return true;
  return flag.startsWith("e") && POWERSHELL_ENCODED_PARAMS.some((p) => p.startsWith(flag));
}
const SECURITY_READ_SUBCOMMANDS = new Set([
  "find-generic-password",
  "find-internet-password",
  "dump-keychain",
  "export",
]);
const SECRET_TOOL_READ_SUBCOMMANDS = new Set(["lookup", "search", "clear"]);
const SECRET_SERVICE_EXES = new Set(["gdbus", "dbus-send", "busctl"]);
const SECRET_SERVICE_NEEDLE = "org.freedesktop.secrets";
const KEYMGR_NEEDLE = "keymgr.dll";
const INLINE_CODE_NEEDLES = [
  "bun.secrets",
  "secrets.get",
  "keyring",
  "keytar",
  "credread",
  "passwordvault",
  "secret-tool",
  "org.freedesktop.secrets",
];
const XARGS_VALUE_FLAGS = new Set([
  "-n",
  "--max-args",
  "-I",
  "--replace",
  "-d",
  "--delimiter",
  "-a",
  "--arg-file",
  "-P",
  "--max-procs",
  "-s",
  "--max-chars",
  "-E",
  "-l",
  "--max-lines",
]);

function endpointFor(stateDir: string | undefined): string | null {
  try {
    return resolveDaemonEndpoint(stateDir);
  } catch {
    return null;
  }
}

function namesLiveEndpoint(token: string, endpoint: string): boolean {
  if (token.length === 0) return false;
  const norm = (s: string): string => s.replace(/\\/g, "/").toLowerCase();
  return norm(token).includes(norm(endpoint));
}

function isHarnessCliScript(token: string): boolean {
  const norm = token.replace(/\\/g, "/");
  return norm.endsWith("src/runtime/cli.ts");
}

function isHarnessCli(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  const exe = exeBaseOf(argv[0]!);
  if (exe === "koichi") return true;
  if (exe === "bun" || exe === "node") {
    return argv.slice(1).some((t) => isHarnessCliScript(t));
  }
  return false;
}

function explicitStateDir(argv: readonly string[]): string | undefined {
  let found: string | undefined;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--state-dir" && i + 1 < argv.length) {
      found = argv[i + 1];
      i += 1;
      continue;
    }
    if (a.startsWith("--state-dir=")) {
      found = a.slice("--state-dir=".length);
    }
  }
  return found;
}

function sameDir(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const r = resolve(p);
    return process.platform === "win32" ? r.toLowerCase().replace(/\\/g, "/") : r;
  };
  return norm(a) === norm(b);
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
  return null;
}

function powershellEncoded(rest: readonly string[]): boolean {
  return rest.some((a) => {
    if (!/^[/-]/.test(a)) return false;
    const flag = a.replace(/^[/-]+/, "").split(/[:=]/, 1)[0]!.toLowerCase();
    return isEncodedFlag(flag);
  });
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
  if (POWERSHELL_EXES.has(exe)) {
    if (powershellEncoded(rest)) return KEYSTORE_REASON;
    if (rest.some((t) => POWERSHELL_NEEDLES.some((n) => t.toLowerCase().includes(n)))) {
      return KEYSTORE_REASON;
    }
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

function keystoreDenyReason(argv: readonly string[]): string | null {
  let inner: readonly string[] | null = argv;
  for (let depth = 0; depth < 5 && inner !== null; depth++) {
    const reason = keystoreDenyDirect(inner);
    if (reason !== null) return reason;
    inner = unwrapOnce(inner);
  }
  return null;
}

function namesLivePipe(token: string): boolean {
  const app = (APP_DIR.startsWith(".") ? APP_DIR.slice(1) : APP_DIR).toLowerCase();
  const lower = token.replace(/\\/g, "/").toLowerCase();
  return lower.includes(`//./pipe/${app}-`);
}

export function channelDenyReason(
  argv: readonly string[],
  ctx: { stateDir?: string; cwdAbs: string },
): string | null {
  const liveDir = ctx.stateDir ?? defaultStateDir();
  const endpoint = endpointFor(ctx.stateDir);
  for (const token of argv) {
    if (endpoint && namesLiveEndpoint(token, endpoint)) {
      return "run_cmd may not name the live daemon endpoint";
    }
    if (namesLivePipe(token)) {
      return "run_cmd may not name the live daemon endpoint";
    }
  }
  if (isHarnessCli(argv)) {
    const explicit = explicitStateDir(argv);
    if (explicit === undefined) {
      return "run_cmd may not drive the live harness daemon; pass a different --state-dir";
    }
    const candidate = isAbsolute(explicit) ? explicit : resolve(ctx.cwdAbs, explicit);
    if (sameDir(candidate, liveDir)) {
      return "run_cmd may not drive the live harness daemon; pass a different --state-dir";
    }
    return null;
  }
  return keystoreDenyReason(argv);
}
