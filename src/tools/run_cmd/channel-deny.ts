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

function isHarnessCliScript(token: string): boolean {
  const norm = posix.normalize(token.replace(/\\/g, "/")).toLowerCase();
  return norm === "src/runtime/cli.ts" || norm.endsWith("/src/runtime/cli.ts");
}

export function isHarnessCli(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  const exe = exeBaseOf(argv[0]!);
  if (exe === "koichi") return true;
  if (exe === "bun" || exe === "node" || exe === "deno") {
    return argv.slice(1).some((t) => isHarnessCliScript(t));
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
    if (isHarnessCli(candidate)) {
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
