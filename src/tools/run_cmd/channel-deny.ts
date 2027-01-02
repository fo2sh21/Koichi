import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { APP_DIR } from "../../core/app-name.ts";
import { parseSingleFlag } from "../../core/cli-flags.ts";
import { defaultStateDir } from "../../core/state-dir.ts";
import { resolveDaemonEndpoint } from "../../daemon/endpoint.ts";
import { mapMsysWinPath } from "../path-policy.ts";
import { norm as normPath, sanitizePathInput } from "../paths.ts";
import { keystoreDenyReason } from "./keystore-deny.ts";
import { wrappedArgvs } from "./keystore-unwrap.ts";
import { exeBaseOf } from "./table.ts";
import { splitScriptStages } from "./unwrap-tables.ts";
import { walkCommandArgvs } from "./write-targets.ts";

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

const RUNNER_EXES = new Set([
  "bun",
  "bunx",
  "node",
  "deno",
  "tsx",
  "ts-node",
  "ts-node-esm",
  "npx",
  "npm",
  "pnpm",
  "pnpx",
  "yarn",
]);
const RUNNER_CWD_FLAGS = new Set(["--cwd", "--dir", "--prefix", "-C"]);

function cleanExeBase(token: string): string {
  return exeBaseOf(token.replace(/[ .]+$/, ""));
}

function isKoichiProgramToken(token: string): boolean {
  if (token.length === 0 || token.startsWith("-")) return false;
  const noTrail = token.replace(/[ .]+$/, "");
  const base = noTrail.split(/[/\\]/).pop() ?? noTrail;
  const noVer = base.replace(/(?!^)@[^/@]*$/, "");
  return /^koichi(\.(exe|cmd|bat|ps1|com))?$/i.test(noVer);
}

function isCliScriptEnding(p: string): boolean {
  const norm = posix.normalize(p.replace(/\\/g, "/")).toLowerCase();
  return (
    norm === "src/runtime/cli.ts" ||
    norm.endsWith("/src/runtime/cli.ts") ||
    norm === "bin/koichi.ts" ||
    norm.endsWith("/bin/koichi.ts")
  );
}

function stripSegmentTrailing(token: string): string {
  return token
    .split(/[/\\]/)
    .map((seg) => (seg === "" || seg === "." || seg === ".." || /^[a-zA-Z]:$/.test(seg) ? seg : seg.replace(/[ .]+$/, "")))
    .join("/");
}

function isHarnessCliScript(token: string, cwdAbs?: string): boolean {
  if (token.length === 0 || token.startsWith("-")) return false;
  const cleaned = stripSegmentTrailing(token);
  if (isCliScriptEnding(cleaned)) return true;
  const joined = isAbsolute(cleaned)
    ? cleaned
    : cwdAbs === undefined
      ? undefined
      : isAbsolute(cwdAbs)
        ? resolve(cwdAbs, cleaned)
        : posix.join(cwdAbs.replace(/\\/g, "/"), cleaned);
  if (joined === undefined) return false;
  if (isCliScriptEnding(joined)) return true;
  if (isAbsolute(joined) && isCliScriptEnding(canonicalDir(joined))) return true;
  return false;
}

function runnerCwdValue(argv: readonly string[], i: number): { dir: string; step: number } | null {
  const a = argv[i]!;
  if (RUNNER_CWD_FLAGS.has(a)) {
    const next = argv[i + 1];
    return next !== undefined && next.length > 0 ? { dir: next, step: 1 } : null;
  }
  for (const flag of ["--cwd=", "--dir=", "--prefix="]) {
    if (a.startsWith(flag)) {
      const val = a.slice(flag.length);
      return val.length > 0 ? { dir: val, step: 0 } : null;
    }
  }
  if (a.startsWith("-C") && a.length > 2) {
    const val = a.startsWith("-C=") ? a.slice(3) : a.slice(2);
    return val.length > 0 ? { dir: val, step: 0 } : null;
  }
  return null;
}

function runsInlineCode(argv: readonly string[]): boolean {
  const exe = cleanExeBase(argv[0]!);
  const first = argv[1] ?? "";
  if (exe === "deno") return first === "eval";
  return (exe === "bun" || exe === "node") && ["-e", "--eval", "-p", "--print"].includes(first);
}

export function harnessCliIndex(argv: readonly string[], cwdAbs?: string): number {
  if (argv.length === 0) return -1;
  if (isKoichiProgramToken(argv[0]!)) return 0;
  if (!RUNNER_EXES.has(cleanExeBase(argv[0]!))) return -1;
  let cwd = cwdAbs;
  let afterDashDash = false;
  for (let i = 1; i < argv.length; i++) {
    const t = argv[i]!;
    if (!afterDashDash) {
      if (t === "--") {
        afterDashDash = true;
        continue;
      }
      const cwdFlag = runnerCwdValue(argv, i);
      if (cwdFlag !== null) {
        cwd = isAbsolute(cwdFlag.dir)
          ? cwdFlag.dir
          : cwd !== undefined
            ? resolve(cwd, cwdFlag.dir)
            : cwdFlag.dir;
        i += cwdFlag.step;
        continue;
      }
    }
    if (isKoichiProgramToken(t) || isHarnessCliScript(t, cwd)) return i;
  }
  return -1;
}

export function isHarnessCli(argv: readonly string[], cwdAbs?: string): boolean {
  return harnessCliIndex(argv, cwdAbs) >= 0;
}

const OWN_COMMANDS = new Set(["mcp-serve", "connect", "disconnect"]);
const CLI_VALUE_FLAGS = new Set(["--state-dir", "--project-root", "--harness-root", "--allowed-roots", "--db"]);

function cliSubcommand(argv: readonly string[], cliIndex: number): string | null {
  for (let i = cliIndex + 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") return null;
    if (token.startsWith("-")) {
      if (CLI_VALUE_FLAGS.has(token)) i++;
      continue;
    }
    return token;
  }
  return null;
}

export function koichiOwnCommand(argv: readonly string[], cwdAbs?: string): string | null {
  for (const candidate of [argv, ...wrappedArgvs(argv)]) {
    const idx = harnessCliIndex(candidate, cwdAbs);
    if (idx < 0) continue;
    const sub = cliSubcommand(candidate, idx);
    if (sub !== null && OWN_COMMANDS.has(sub)) return sub;
  }
  return null;
}

function stripWinTrailing(p: string): string {
  if (process.platform !== "win32") return p;
  return p
    .split(/([/\\])/)
    .map((part) => {
      if (part === "" || part === "/" || part === "\\" || part === "." || part === ".." || /^[a-zA-Z]:$/.test(part)) {
        return part;
      }
      return part.replace(/[ .]+$/, "");
    })
    .join("");
}

function canonicalDir(p: string): string {
  const abs = resolve(stripWinTrailing(mapMsysWinPath(p)));
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      const joined = tail.length > 0 ? join(real, ...tail.reverse()) : real;
      return normPath(joined);
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return normPath(abs);
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

function sameDir(a: string, b: string): boolean {
  return canonicalDir(a) === canonicalDir(b);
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
  const candidates: Array<{ argv: readonly string[]; cwd: string | null }> = [];
  const seen = new Set<string>();
  const droppedKeys = new Set<string>();
  walkCommandArgvs(
    argv,
    ctx.cwdAbs,
    (candidate, cwd) => {
      seen.add(JSON.stringify(candidate));
      candidates.push({ argv: candidate, cwd });
    },
    (droppedText) => {
      for (const stage of splitScriptStages(droppedText)) {
        droppedKeys.add(JSON.stringify(stage));
      }
    },
  );
  for (const fallback of wrappedArgvs(argv)) {
    const key = JSON.stringify(fallback);
    if (!seen.has(key) && !droppedKeys.has(key)) {
      seen.add(key);
      candidates.push({ argv: fallback, cwd: ctx.cwdAbs });
    }
  }
  const npmValidatedTails = new Set<string>();
  for (const { argv: candidate, cwd } of candidates) {
    for (const token of candidate) {
      if (endpoint && namesLiveEndpoint(token, endpoint)) {
        return "run_cmd may not name the live daemon endpoint";
      }
      if (namesLivePipe(token)) {
        return "run_cmd may not name the live daemon endpoint";
      }
    }
    const cliIdx = harnessCliIndex(candidate, cwd ?? undefined);
    if (cliIdx >= 0 && !npmValidatedTails.has(JSON.stringify(candidate))) {
      const own = cliSubcommand(candidate, cliIdx);
      if (own !== null && OWN_COMMANDS.has(own)) return `run_cmd may not run koichi ${own}`;
      const isNpm = cleanExeBase(candidate[0]!) === "npm";
      // Inline code is what runs here, so cli.ts is only an argument; first place only, where the flag cannot be another flag's value.
      let flagStart = runsInlineCode(candidate) ? 3 : cliIdx + 1;
      if (isNpm) {
        const dashIdx = candidate.indexOf("--", 1);
        if (dashIdx < 0) {
          return "run_cmd may not drive the live harness daemon; pass a different --state-dir";
        }
        flagStart = Math.max(cliIdx, dashIdx) + 1;
      }
      const flag = parseSingleFlag(candidate, "--state-dir", flagStart);
      if (!flag.ok) {
        return flag.reason === "duplicate"
          ? "run_cmd may not pass --state-dir more than once"
          : "run_cmd may not drive the live harness daemon; pass a different --state-dir";
      }
      if (flag.value === undefined) {
        return "run_cmd may not drive the live harness daemon; pass a different --state-dir";
      }
      if (!sanitizePathInput(flag.value).ok) {
        return "run_cmd may not pass an unsafe --state-dir";
      }
      const mapped = mapMsysWinPath(flag.value);
      if (!isAbsolute(mapped) && cwd === null) {
        return "run_cmd may not pass a relative --state-dir after an unknown directory change";
      }
      const resolved = isAbsolute(mapped) ? mapped : resolve(cwd!, mapped);
      if (sameDir(resolved, liveDir)) {
        return "run_cmd may not drive the live harness daemon; pass a different --state-dir";
      }
      if (isNpm) {
        // npm strips its own `--` before spawning the target, so skip the unwrap copy that retains it.
        npmValidatedTails.add(JSON.stringify(candidate.slice(cliIdx)));
      }
    }
  }
  return keystoreDenyReason(argv, ctx.cwdAbs);
}
