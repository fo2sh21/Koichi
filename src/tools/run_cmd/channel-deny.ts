import { isAbsolute, resolve } from "node:path";
import { APP_DIR } from "../../core/app-name.ts";
import { defaultStateDir } from "../../core/state-dir.ts";
import { resolveDaemonEndpoint } from "../../daemon/endpoint.ts";
import { keystoreDenyReason } from "./keystore-deny.ts";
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
  const norm = token.replace(/\\/g, "/");
  return norm.endsWith("src/runtime/cli.ts");
}

export function isHarnessCli(argv: readonly string[]): boolean {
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
  return keystoreDenyReason(argv, ctx.cwdAbs);
}
