import { isAbsolute, relative } from "node:path";
import { appendEvent } from "../../core/event-log.ts";
import type { LedgerEntry } from "../../context/ledger/ledger.ts";
import { ruleBreach, ruleMatcher, ruleTreeBreach, type RuleMatcher } from "../../context/ledger/rule-matchers.ts";
import { readLedger } from "../../context/ledger/store.ts";
import type { Verdict } from "../../gateway/gateway.ts";
import { runCmdWriteTargetDetails } from "../../tools/run_cmd/write-targets.ts";
import { activeRegistry } from "../../tools/toolsets.ts";
import { getTool } from "../../tools/registry.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import type { RunContext } from "./run-context.ts";

export interface LedgerBreachContext {
  db: RunContext["db"];
  runId: RunContext["runId"];
  opts: Pick<RunContext["opts"], "projectRoot" | "registry">;
  activeToolsets?: readonly string[];
}

function displayPath(projectRoot: string, abs: string): string {
  const rel = relative(projectRoot, abs).replace(/\\/g, "/");
  if (rel === "") return ".";
  return rel.length > 0 && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel) ? rel : abs;
}

export function ledgerBreach(
  rc: LedgerBreachContext,
  toolName: string,
  args: unknown,
): { entry: LedgerEntry; matcher: RuleMatcher; detail: string } | null {
  const active = readLedger(rc.db, { runId: rc.runId }).active;
  const def = getTool(activeRegistry(rc.opts.registry, rc.activeToolsets), toolName);
  const writePaths: string[] = [];
  const treePaths: string[] = [];
  const pushUnique = (list: string[], seen: Set<string>, value: string): void => {
    if (seen.has(value)) return;
    seen.add(value);
    list.push(value);
  };
  const seenWritePaths = new Set<string>();
  const seenTreePaths = new Set<string>();
  if (def !== undefined && def.tier !== "read") {
    const rec = (args ?? {}) as Record<string, unknown>;
    for (const k of def.paths ?? []) {
      const v = rec[k];
      if (typeof v === "string") pushUnique(writePaths, seenWritePaths, v);
    }
  }
  if (toolName === "run_cmd") {
    for (const target of runCmdWriteTargetDetails(args, rc.opts.projectRoot)) {
      const shown = displayPath(rc.opts.projectRoot, target.path);
      pushUnique(writePaths, seenWritePaths, shown);
      if (target.wholeTree) pushUnique(treePaths, seenTreePaths, shown);
    }
  }
  if (toolName === "delete_path" || toolName === "move_path") {
    const rec = (args ?? {}) as Record<string, unknown>;
    const src = toolName === "delete_path" ? rec.path : rec.from;
    if (typeof src === "string") pushUnique(treePaths, seenTreePaths, src);
  }
  const call = { tool: toolName, args, projectRoot: rc.opts.projectRoot, writePaths };
  for (const entry of active) {
    if (entry.kind !== "rule" || entry.confirmed !== true) continue;
    const matcher = ruleMatcher(entry.text);
    if (matcher === null) continue;
    const detail = ruleBreach(matcher, call) ?? (treePaths.length > 0 ? ruleTreeBreach(matcher, call, treePaths) : null);
    if (detail !== null) return { entry, matcher, detail };
  }
  return null;
}

export function ledgerBlockReason(entry: LedgerEntry, detail: string): string {
  return `blocked by confirmed rule ${entry.id} ${JSON.stringify(entry.text)}: ${detail}. Only the user can lift it, by removing ${entry.id} in /rules.`;
}

export function applyLedgerRules(
  rc: RunContext,
  verdict: Verdict,
  input: { nodeId: string; toolName: string; args: unknown; proposalId: () => number | undefined },
): Verdict {
  if (verdict.verdict === "deny") return verdict;
  const hit = ledgerBreach(rc, input.toolName, input.args);
  if (hit === null) return verdict;
  const proposalId = input.proposalId();
  withLogWriteRetry("constraint.blocked", () =>
    appendEvent(
      rc.db,
      rc.runId,
      "constraint.blocked",
      {
        nodeId: input.nodeId,
        proposalId,
        tool: input.toolName,
        ruleId: hit.entry.id,
        ruleText: hit.entry.text,
        matcher: hit.matcher,
        detail: hit.detail,
      },
      { parentId: proposalId, actor: "kernel" },
    ),
  );
  return { verdict: "deny", reason: ledgerBlockReason(hit.entry, hit.detail) };
}
