import { lstatSync } from "node:fs";
import { relative, resolve } from "node:path";
import { appendEvent } from "../../core/event-log.ts";
import type { Mode, Verdict } from "../../gateway/chain-types.ts";
import { commandTextNamesPolicy } from "../../gateway/permissions/policy-text.ts";
import { argsRepeatResults } from "../../gateway/review/untrusted-args.ts";
import { parseCommand } from "../../tools/run_cmd/parse.ts";
import { askAutoApprove } from "../../hooks/auto-approve.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL } from "../../mcp/types.ts";
import { resolveInRoot, type EffectClass } from "../../tools/contracts.ts";
import { isProtectedPath, stageIsDisallowed } from "./hook-answer-command.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import type { RunContext } from "./run-context.ts";

const ALLOWED_EFFECT_CLASSES: ReadonlySet<EffectClass> = new Set(["file_write", "process_spawn"]);
const ALLOWED_PERM_CATEGORIES: ReadonlySet<string> = new Set(["writeProject", "cmd", "cmdReadOnly"]);
const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file", "hashline_edit", "move_path", "delete_path"]);
const SKILL_FOLDER_RE = /(^|[\s"'=:])(\.[\\/])?(\.(agents|claude|koichi)[\\/])?skills[ .]*(?::[^/\\\s"']*)?([\s"'/\\]|$)/i;
const GIT_PUSH_RE = /\bgit['"]?\s+(?:['"]?-\S+['"]?(?:\s+['"]?\S+['"]?)?\s+)*['"]?push\b/i;
const SEARCH_EXE_RE = /^(?:grep|rg)(?:\.(?:exe|cmd|bat|com))?$/i;
const GIT_EXE_RE = /^git(?:\.exe)?$/i;

function isSearchStage(argv: readonly string[]): boolean {
  if (SEARCH_EXE_RE.test(argv[0] ?? "")) return true;
  if (!GIT_EXE_RE.test(argv[0] ?? "")) return false;
  return (argv[1] === "--no-pager" ? argv[2] : argv[1]) === "grep";
}

const PACKAGE_SETTINGS_TEXT_RE =
  /(^|[\s"'/\\=:])(package\.json|package-lock\.json|bun\.lockb?|bunfig\.toml|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|requirements\.txt|cargo\.toml|go\.mod|gnumakefile|makefile|agents\.md|claude\.md|\.npmrc|\.yarnrc(\.yml)?|\.git(attributes|ignore|modules))[ .]*(?::[^/\\\s"']*)?([\s"'/\\]|$)/i;

export { isProtectedPath };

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
    if (input.toolName === "move_path") {
      const argsObj = typeof input.args === "object" && input.args !== null ? (input.args as Record<string, unknown>) : null;
      if (
        !argsObj ||
        typeof argsObj.from !== "string" ||
        argsObj.from.length === 0 ||
        typeof argsObj.to !== "string" ||
        argsObj.to.length === 0
      ) {
        return false;
      }
      const fromRes = resolveInRoot(input.projectRoot, argsObj.from);
      if (fromRes.status !== "ok") return false;
      const toRes = resolveInRoot(input.projectRoot, argsObj.to);
      if (toRes.status !== "ok" && toRes.status !== "missing") return false;
      const fromAbs = fromRes.abs;
      const toAbs = toRes.status === "ok" ? toRes.abs : resolve(input.projectRoot, argsObj.to);
      try {
        const st = lstatSync(fromAbs);
        if (st.isSymbolicLink() || st.isDirectory()) return false;
      } catch {
        return false;
      }
      if (isProtectedPath(fromAbs, input.projectRoot, input.stateDir, input.harnessRoot)) return false;
      if (isProtectedPath(toAbs, input.projectRoot, input.stateDir, input.harnessRoot)) return false;
    }
    if (isProtectedPath(verdict.abs, input.projectRoot, input.stateDir, input.harnessRoot)) return false;
    return true;
  }

  if (eff === "process_spawn") {
    if (input.toolName !== "run_cmd") return false;
    const argsObj = typeof input.args === "object" && input.args !== null ? (input.args as Record<string, unknown>) : null;
    if (!argsObj || argsObj.background !== undefined) return false;
    // Path operands are checked from the project root, so a command started elsewhere is not answered.
    if (argsObj.cwd !== undefined && (typeof argsObj.cwd !== "string" || relative(input.projectRoot, resolve(input.projectRoot, argsObj.cwd)) !== "")) return false;
    const cmd = argsObj.command;
    if (typeof cmd !== "string" || cmd.trim().length === 0) return false;
    if (GIT_PUSH_RE.test(cmd)) return false;
    const parsed = parseCommand(cmd);
    if (!parsed.ok) return false;
    if (parsed.chain.stages.some((st) => stageIsDisallowed(st.argv, input.projectRoot, input.stateDir, input.harnessRoot))) return false;
    if (commandTextNamesPolicy(cmd, parsed.chain)) return false;
    const searchOnly = parsed.chain.stages.every((st) => isSearchStage(st.argv));
    if (!searchOnly && SKILL_FOLDER_RE.test(cmd)) return false;
    if (!searchOnly && PACKAGE_SETTINGS_TEXT_RE.test(cmd)) return false;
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
