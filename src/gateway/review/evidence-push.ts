import { spawnSync } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { sha256Hex } from "../../core/state-dir.ts";
import { ensureEmptyHooksDir, hardenGitArgs } from "../../tools/git/hardened.ts";
import { gitProbeEnv } from "../../tools/git/repo-top.ts";
import { resolveInAllowedRoots } from "../../tools/paths.ts";
import { resolveExecutable } from "../../tools/run_cmd/resolve-exe.ts";
import { gitSubcommand } from "../../tools/run_cmd/table.ts";
import type { EvidenceScope } from "./evidence.ts";
import { scrubText } from "./input.ts";

const MANY_REFS = /^--(all|branches|mirror|tags|follow-tags|prune)$/;
const VALUED = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);
const MAX_COMMITS = 20;

const withoutLogin = (text: string): string => scrubText(text.replace(/(\w+:\/\/)[^/@\s]*@/g, "$1"));

/** What a push would send and where, from the local repository only: a review must never contact a remote. */
export function pushEvidence(argv: readonly string[], cwd: string, scope: EvidenceScope): { text: string; gaps: string[] } {
  const args = argv.slice(1);
  const sub = gitSubcommand([...args]);
  let dir = cwd;
  const globals = args.slice(0, args.length - sub.length);
  for (let i = 0; i < globals.length; i++) {
    if (globals[i] !== "-C" || globals[i + 1] === undefined) return { text: "", gaps: ["what this push sends: it changes git settings on the command line"] };
    const next = globals[++i]!;
    dir = isAbsolute(next) ? resolve(next) : resolve(dir, next);
  }
  if (sub[0] !== "push") return { text: "", gaps: [`what git ${sub[0]} sends`] };
  if (resolveInAllowedRoots(scope.projectRoot, scope.allowedRoots, dir).status !== "ok") return { text: "", gaps: ["what this push sends: the repository is outside the folders the agent may read"] };

  const found = resolveExecutable("git", { projectRoot: scope.projectRoot, env: process.env });
  if (found.kind !== "file") return { text: "", gaps: ["what this push sends: git was not found"] };
  const hooks = ensureEmptyHooksDir();
  const env = gitProbeEnv(scope.projectRoot, hooks);
  const git = (...cmd: string[]): string | null => {
    const proc = spawnSync(found.path, hardenGitArgs(cmd, hooks), { cwd: dir, env, shell: false, windowsHide: true, timeout: 5000, encoding: "utf8" });
    return proc.error || proc.status !== 0 ? null : String(proc.stdout ?? "").trim();
  };

  const words: string[] = [];
  const rest = sub.slice(1);
  for (let i = 0; i < rest.length; i++) {
    if (VALUED.has(rest[i]!)) i++;
    else if (!rest[i]!.startsWith("-")) words.push(rest[i]!);
  }
  const refspecs = words.slice(1);
  const gaps: string[] = [];
  const branch = git("symbolic-ref", "--short", "-q", "HEAD");
  const lines = [
    `Remotes set up here:\n${withoutLogin(git("remote", "-v") || "(none)")}`,
    `Current branch: ${branch ?? "(none)"}`,
    `Where that branch normally pushes: ${git("rev-parse", "--abbrev-ref", "@{push}") ?? "(not set)"}`,
  ];
  const sources = refspecs.length > 0 ? refspecs.map((r) => r.replace(/^\+/, "").split(":")[0]!).filter((r) => r !== "") : ["HEAD"];
  const tips: string[] = [];
  for (const source of sources) {
    const tip = source.startsWith("-") ? null : git("rev-parse", "--verify", "-q", `${source}^{commit}`);
    if (tip === null) gaps.push(`which commits "${source}" stands for`);
    else tips.push(tip);
    lines.push(`Pushes ${source}: ${tip ?? "not found"}`);
  }
  if (refspecs.length < 1 || rest.some((a) => MANY_REFS.test(a))) lines.push(`Fingerprint of all branches and tags: ${sha256Hex(git("for-each-ref", "refs/heads", "refs/tags") ?? "").slice(0, 16)}`);
  if (tips.length > 0) {
    const log = git("log", "--no-color", `--max-count=${MAX_COMMITS}`, "--format=%h %s", "--name-only", ...tips, "--not", "--remotes");
    if (log === null) gaps.push("the commits this push sends");
    else lines.push(`Commits no remote has yet, as last fetched (at most ${MAX_COMMITS}), with their files:\n${withoutLogin(log || "(none)")}`);
  }
  return { text: lines.join("\n"), gaps };
}
