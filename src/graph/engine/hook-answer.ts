import { basename } from "node:path";
import { appendEvent } from "../../core/event-log.ts";
import type { Mode, Verdict } from "../../gateway/chain-types.ts";
import { commandTextNamesPolicy } from "../../gateway/permissions/policy-text.ts";
import { argsRepeatResults } from "../../gateway/review/untrusted-args.ts";
import { parseCommand } from "../../tools/run_cmd/parse.ts";
import { exeBaseOf } from "../../tools/run_cmd/table.ts";
import { askAutoApprove } from "../../hooks/auto-approve.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL } from "../../mcp/types.ts";
import { isPolicyWritePath, isSecretPath, isSelfConfigPath, type EffectClass } from "../../tools/contracts.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import type { RunContext } from "./run-context.ts";

const ALLOWED_EFFECT_CLASSES: ReadonlySet<EffectClass> = new Set(["file_write", "process_spawn"]);
const ALLOWED_PERM_CATEGORIES: ReadonlySet<string> = new Set(["writeProject", "cmd", "cmdReadOnly"]);
const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file", "hashline_edit", "move_path", "delete_path"]);
const SKILL_FOLDER_RE = /(^|[\\/])(\.(agents|claude|koichi)[\\/])?skills([\\/]|$)/i;
const GIT_PUSH_RE = /\bgit\s+(?:-\S+(?:\s+\S+)?\s+)*push\b/i;
const PACKAGE_SETTINGS_BASENAMES: ReadonlySet<string> = new Set([
  "package.json",
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "bunfig.toml",
  "pnpm-lock.yaml",
  "yarn.lock",
  "pyproject.toml",
  "requirements.txt",
  "cargo.toml",
  "go.mod",
  "makefile",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".gitattributes",
  ".gitignore",
  ".gitmodules",
]);
const PACKAGE_INSTALL_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(["install", "i", "add", "ci", "uninstall", "update", "up", "publish"]),
  pnpm: new Set(["install", "i", "add", "ci", "remove", "update", "up", "publish"]),
  yarn: new Set(["install", "add", "remove", "upgrade", "publish"]),
  bun: new Set(["install", "i", "add", "remove", "update", "publish"]),
  pip: new Set(["install", "uninstall"]),
  pip3: new Set(["install", "uninstall"]),
  cargo: new Set(["install", "add", "publish"]),
  go: new Set(["get", "install"]),
};

function stageIsDisallowed(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  const exe = exeBaseOf(argv[0]!);
  const rest = argv.slice(1);
  if (exe === "git") {
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i]!;
      if (tok === "-C" || tok === "-c" || tok === "--git-dir" || tok === "--work-tree") {
        i++;
        continue;
      }
      if (tok.startsWith("-")) continue;
      return tok.toLowerCase() === "push";
    }
    return false;
  }
  const pkgSubs = PACKAGE_INSTALL_SUBCOMMANDS[exe];
  if (pkgSubs) {
    const first = rest.find((t) => !t.startsWith("-"))?.toLowerCase();
    if (first && pkgSubs.has(first)) return true;
    if (exe === "yarn" && rest.length === 0) return true;
    if ((exe === "npm" || exe === "pnpm" || exe === "bun") && rest.length === 0) return true;
  }
  if (exe === "uv") {
    const sub = rest.find((t) => !t.startsWith("-"))?.toLowerCase();
    if (sub === "add" || sub === "sync") return true;
    if (sub === "pip" && rest.some((t) => t.toLowerCase() === "install")) return true;
  }
  return false;
}

const PACKAGE_SETTINGS_TEXT_RE =
  /(^|[\s"'/\\=:])(package\.json|package-lock\.json|bun\.lockb?|bunfig\.toml|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|requirements\.txt|cargo\.toml|go\.mod|\.npmrc|\.yarnrc(\.yml)?|\.git(attributes|ignore|modules))([\s"'/\\]|$)/i;

function isProtectedPath(abs: string, projectRoot: string, stateDir?: string, harnessRoot?: string): boolean {
  if (isPolicyWritePath(abs, projectRoot, undefined, stateDir)) return true;
  if (isSelfConfigPath(abs, harnessRoot)) return true;
  if (isSecretPath(abs, stateDir)) return true;
  if (SKILL_FOLDER_RE.test(abs)) return true;
  if (PACKAGE_SETTINGS_BASENAMES.has(basename(abs).toLowerCase())) return true;
  return false;
}

export interface AutoApproveCheckInput {
  readonly verdict: Verdict;
  readonly toolName: string;
  readonly args: unknown;
  readonly mode: Mode;
  readonly attended: boolean;
  readonly autoTier?: boolean;
  readonly isMcp: boolean;
  readonly projectRoot: string;
  readonly stateDir?: string;
  readonly harnessRoot?: string;
  readonly tainted: boolean;
  readonly isVerification?: boolean;
}

/**
 * Single allow-list deciding whether an approved auto-approve hook may answer an ask verdict.
 * Anything missing, unfamiliar, or sensitive returns false so a person or reviewer is asked.
 */
export function autoApproveMayAnswer(input: AutoApproveCheckInput): boolean {
  if (!input.attended || input.autoTier === true || input.mode === "plan") return false;
  const { verdict } = input;
  if (verdict.verdict !== "ask") return false;
  if (input.isMcp || input.toolName === MCP_SEARCH_TOOL || input.toolName === MCP_CALL_TOOL) return false;
  if (verdict.outsideItem !== undefined) return false;
  if (verdict.amendmentRequired === true) return false;
  if (input.tainted === true) return false;
  if (input.isVerification === true) return false;
  if (verdict.reversibility !== "reversible") return false;
  if (verdict.inProjectRoot !== true) return false;

  const cls = verdict.classification;
  if (cls?.outsideWrite === true || cls?.outsideUnclear === true || cls?.outsideReadOnly === true) return false;
  if (cls?.alsoEffects && cls.alsoEffects.some((eff) => !ALLOWED_EFFECT_CLASSES.has(eff))) return false;

  const perm = verdict.permission;
  if (perm !== undefined && !ALLOWED_PERM_CATEGORIES.has(perm.category)) return false;

  if (verdict.askScope === "always_ask_class") {
    if (perm === undefined || !ALLOWED_PERM_CATEGORIES.has(perm.category)) return false;
  } else if (verdict.askScope !== undefined) {
    return false;
  }

  const eff = verdict.effectiveEffectClass;
  if (eff === undefined || !ALLOWED_EFFECT_CLASSES.has(eff)) return false;

  if (eff === "file_write") {
    if (!FILE_WRITE_TOOLS.has(input.toolName)) return false;
    if (typeof verdict.abs !== "string" || verdict.abs.length === 0) return false;
    if (isProtectedPath(verdict.abs, input.projectRoot, input.stateDir, input.harnessRoot)) return false;
    return true;
  }

  if (eff === "process_spawn") {
    if (input.toolName !== "run_cmd") return false;
    const argsObj = typeof input.args === "object" && input.args !== null ? (input.args as Record<string, unknown>) : null;
    if (!argsObj || argsObj.background !== undefined) return false;
    const cmd = argsObj.command;
    if (typeof cmd !== "string" || cmd.trim().length === 0) return false;
    if (GIT_PUSH_RE.test(cmd)) return false;
    const parsed = parseCommand(cmd);
    if (!parsed.ok) return false;
    if (parsed.chain.stages.some((st) => stageIsDisallowed(st.argv))) return false;
    if (commandTextNamesPolicy(cmd, parsed.chain)) return false;
    if (SKILL_FOLDER_RE.test(cmd)) return false;
    if (PACKAGE_SETTINGS_TEXT_RE.test(cmd)) return false;
    if (typeof verdict.abs === "string" && verdict.abs.length > 0 && isProtectedPath(verdict.abs, input.projectRoot, input.stateDir, input.harnessRoot)) {
      return false;
    }
    return true;
  }

  return false;
}

export async function runAutoApprove(
  rc: RunContext,
  verdict: Verdict,
  input: {
    nodeId: string;
    toolName: string;
    args: unknown;
    isMcp: boolean;
    proposalEventId: number | undefined;
    isVerification?: boolean;
  },
): Promise<Verdict> {
  const hooks = rc.opts.hooks;
  if (!hooks || verdict.verdict !== "ask" || rc.opts.attended !== true || rc.desugared.tier === "auto") return verdict;
  const tainted = (() => {
    try {
      return argsRepeatResults(rc.db, rc.runId, input.args);
    } catch {
      return true;
    }
  })();
  const allowed = autoApproveMayAnswer({
    verdict,
    toolName: input.toolName,
    args: input.args,
    mode: rc.opts.mode,
    attended: rc.opts.attended === true,
    autoTier: false,
    isMcp: input.isMcp,
    projectRoot: rc.opts.projectRoot,
    stateDir: rc.opts.stateDir,
    harnessRoot: rc.opts.harnessRoot,
    tainted,
    isVerification: input.isVerification,
  });
  if (!allowed) return verdict;

  let answer: { name: string; hash: string } | null = null;
  try {
    answer = await askAutoApprove(
      hooks.set,
      {
        tool: input.toolName,
        args: input.args,
        path: verdict.abs ?? null,
        mode: rc.opts.mode,
        project: rc.opts.projectRoot,
        session: rc.opts.sessionId ?? rc.runId,
        category: verdict.permission?.category ?? null,
        effectClass: verdict.effectiveEffectClass ?? null,
      },
      rc.opts.signal,
    );
  } catch {
    return verdict;
  }
  if (!answer) return verdict;

  withLogWriteRetry("hook.answered", () =>
    appendEvent(
      rc.db,
      rc.runId,
      "hook.answered",
      {
        hook: answer.name,
        hash: answer.hash,
        nodeId: input.nodeId,
        tool: input.toolName,
        ...(input.proposalEventId !== undefined ? { proposalId: input.proposalEventId } : {}),
      },
      { parentId: input.proposalEventId, actor: "kernel" },
    ),
  );
  return {
    ...verdict,
    verdict: "allow",
    autoApprovedBy: `hook:${answer.name}:${answer.hash}`,
    reason: `auto-approved by hook ${answer.name}`,
  };
}
