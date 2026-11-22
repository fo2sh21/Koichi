import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STRIPPED_GIT_ENV = new Set([
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_EXTERNAL_DIFF",
  "GIT_PAGER",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "GIT_EXEC_PATH",
  "GIT_TEMPLATE_DIR",
  "GIT_DIR",
  "GIT_WORK_TREE",
]);

const PINNED_GIT_ENV = new Set([
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_GLOBAL",
  "GIT_TERMINAL_PROMPT",
]);

const GIT_VALUED_GLOBAL_OPTS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
]);

const DIFF_READ_SUBCOMMANDS = new Set(["diff", "log", "show"]);

export const DRIVER_SETTING_RE = /^(filter|diff|merge)\..+\.(clean|smudge|process|textconv|command|driver)$/i;

const FILTER_REQUIRED_RE = /^filter\..+\.required$/i;

const GPG_PIN_ARGS = [
  "-c",
  "log.showSignature=false",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "tag.gpgsign=false",
  "-c",
  "push.gpgSign=false",
  "-c",
  "gpg.program=",
  "-c",
  "gpg.openpgp.program=",
  "-c",
  "gpg.x509.program=",
  "-c",
  "gpg.ssh.program=",
  "-c",
  "gpg.ssh.defaultKeyCommand=",
];

function assertSafeDriverOverride(assignment: string): void {
  const fail = (): Error => new Error(`refusing to run git with unsafe driver override: ${assignment}`);
  const eq = assignment.indexOf("=");
  if (eq <= 0) throw fail();
  const key = assignment.slice(0, eq);
  const value = assignment.slice(eq + 1);
  if (/[\0\r\n]/.test(key)) throw fail();
  if (FILTER_REQUIRED_RE.test(key)) {
    if (value !== "false") throw fail();
    return;
  }
  if (DRIVER_SETTING_RE.test(key)) {
    if (value !== "") throw fail();
    return;
  }
  throw fail();
}

export function ensureEmptyHooksDir(baseDir?: string): string {
  const dir = baseDir ? join(baseDir, "empty-git-hooks") : join(tmpdir(), "lma-empty-git-hooks");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function hardenedGitEnv(
  baseEnv: Record<string, string>,
  _emptyHooksDir?: string,
): Record<string, string> {
  const win = process.platform === "win32";
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    const key = win ? k.toUpperCase() : k;
    if (STRIPPED_GIT_ENV.has(key) || PINNED_GIT_ENV.has(key)) continue;
    out[k] = v;
  }
  out["GIT_CONFIG_NOSYSTEM"] = "1";
  out["GIT_CONFIG_GLOBAL"] = "";
  out["GIT_TERMINAL_PROMPT"] = "0";
  return out;
}

function findGitSubcommandIndex(args: readonly string[]): number {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "--") return -1;
    if (GIT_VALUED_GLOBAL_OPTS.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("-")) {
      i += 1;
      continue;
    }
    return i;
  }
  return -1;
}

function findModelConfigOverride(args: readonly string[], end: number): string | null {
  let i = 0;
  while (i < end) {
    const a = args[i]!;
    if (a === "--") break;
    if (a === "-c" || (a.startsWith("-c") && a.length > 2) || a === "--config-env" || a.startsWith("--config-env=")) {
      return a;
    }
    if (GIT_VALUED_GLOBAL_OPTS.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("-")) {
      i += 1;
      continue;
    }
    break;
  }
  return null;
}

export function hardenGitArgs(args: readonly string[], emptyHooksDir: string): string[];
export function hardenGitArgs(
  args: readonly string[],
  emptyHooksDir: string,
  driverOverrides: readonly string[],
): string[];
export function hardenGitArgs(
  args: readonly string[],
  emptyHooksDir: string,
  driverOverrides?: readonly string[],
): string[] {
  const prefix: string[] = [
    "-c",
    `core.hooksPath=${emptyHooksDir}`,
    "-c",
    "core.fsmonitor=",
    "-c",
    "core.pager=cat",
    "-c",
    "diff.external=",
    "-c",
    "credential.helper=",
  ];
  if (driverOverrides !== undefined) {
    prefix.push(...GPG_PIN_ARGS);
    for (const override of driverOverrides) {
      assertSafeDriverOverride(override);
      prefix.push("-c", override);
    }
  }
  prefix.push("--no-pager");
  const subIdx = findGitSubcommandIndex(args);
  const override = findModelConfigOverride(args, subIdx === -1 ? args.length : subIdx);
  if (override !== null) {
    throw new Error(`refusing to run git with model-supplied config override: ${override}`);
  }
  if (subIdx === -1 || !DIFF_READ_SUBCOMMANDS.has(args[subIdx]!)) {
    return [...prefix, ...args];
  }
  let hasNoExtDiff = false;
  let hasNoTextconv = false;
  for (let i = subIdx + 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a === "--no-ext-diff") hasNoExtDiff = true;
    else if (a === "--no-textconv") hasNoTextconv = true;
  }
  const injected: string[] = [];
  if (!hasNoExtDiff) injected.push("--no-ext-diff");
  if (!hasNoTextconv) injected.push("--no-textconv");
  if (injected.length === 0) return [...prefix, ...args];
  return [
    ...prefix,
    ...args.slice(0, subIdx + 1),
    ...injected,
    ...args.slice(subIdx + 1),
  ];
}
