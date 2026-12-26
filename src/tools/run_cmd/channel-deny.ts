import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { APP_DIR } from "../../core/app-name.ts";
import { parseSingleFlag } from "../../core/cli-flags.ts";
import { defaultStateDir } from "../../core/state-dir.ts";
import { resolveDaemonEndpoint } from "../../daemon/endpoint.ts";
import { norm as normPath, sanitizePathInput } from "../paths.ts";
import { keystoreDenyReason } from "./keystore-deny.ts";
import { wrappedArgvs } from "./keystore-unwrap.ts";
import { exeBaseOf } from "./table.ts";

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
  if (cwdAbs !== undefined) {
    const joined = isAbsolute(cleaned)
      ? cleaned
      : isAbsolute(cwdAbs)
        ? resolve(cwdAbs, cleaned)
        : posix.join(cwdAbs.replace(/\\/g, "/"), cleaned);
    if (isCliScriptEnding(joined)) return true;
    if (isAbsolute(joined) && isCliScriptEnding(canonicalDir(joined))) return true;
  }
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

export function isHarnessCli(argv: readonly string[], cwdAbs?: string): boolean {
  if (argv.length === 0) return false;
  if (isKoichiProgramToken(argv[0]!)) return true;
  if (!RUNNER_EXES.has(cleanExeBase(argv[0]!))) return false;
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
    if (isKoichiProgramToken(t) || isHarnessCliScript(t, cwd)) return true;
  }
  return false;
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
  const abs = resolve(stripWinTrailing(p));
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
  const candidates = [argv, ...wrappedArgvs(argv)];
  for (const candidate of candidates) {
    for (const token of candidate) {
      if (endpoint && namesLiveEndpoint(token, endpoint)) {
        return "run_cmd may not name the live daemon endpoint";
      }
      if (namesLivePipe(token)) {
        return "run_cmd may not name the live daemon endpoint";
      }
    }
    if (isHarnessCli(candidate, ctx.cwdAbs)) {
      const flag = parseSingleFlag(candidate, "--state-dir", 1);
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
      const resolved = isAbsolute(flag.value) ? flag.value : resolve(ctx.cwdAbs, flag.value);
      if (sameDir(resolved, liveDir)) {
        return "run_cmd may not drive the live harness daemon; pass a different --state-dir";
      }
    }
  }
  return keystoreDenyReason(argv, ctx.cwdAbs);
}
