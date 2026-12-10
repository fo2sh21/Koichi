import { appendEvent } from "../../core/event-log.ts";
import type { LedgerEntry } from "../../context/ledger/ledger.ts";
import { ruleBreach, ruleMatcher, type RuleMatcher } from "../../context/ledger/rule-matchers.ts";
import { readLedger } from "../../context/ledger/store.ts";
import type { Verdict } from "../../gateway/gateway.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import { rcRegistry, type RunContext } from "./run-context.ts";

export function ledgerBreach(
  rc: RunContext,
  toolName: string,
  args: unknown,
): { entry: LedgerEntry; matcher: RuleMatcher; detail: string } | null {
  const active = readLedger(rc.db, { runId: rc.runId }).active;
  const def = rcRegistry(rc).tools.get(toolName);
  const writePaths: string[] = [];
  if (def !== undefined && def.tier !== "read") {
    const rec = (args ?? {}) as Record<string, unknown>;
    for (const k of def.paths ?? []) {
      const v = rec[k];
      if (typeof v === "string") writePaths.push(v);
    }
  }
  for (const entry of active) {
    if (entry.kind !== "rule" || entry.confirmed !== true) continue;
    const matcher = ruleMatcher(entry.text);
    if (matcher === null) continue;
    const detail = ruleBreach(matcher, { tool: toolName, args, projectRoot: rc.opts.projectRoot, writePaths });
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
  input: { nodeId: string; toolName: string; args: unknown; proposalEventId: number | undefined },
): Verdict {
  if (verdict.verdict === "deny") return verdict;
  const hit = ledgerBreach(rc, input.toolName, input.args);
  if (hit === null) return verdict;
  withLogWriteRetry("constraint.blocked", () =>
    appendEvent(
      rc.db,
      rc.runId,
      "constraint.blocked",
      {
        nodeId: input.nodeId,
        proposalId: input.proposalEventId,
        tool: input.toolName,
        ruleId: hit.entry.id,
        ruleText: hit.entry.text,
        matcher: hit.matcher,
        detail: hit.detail,
      },
      { parentId: input.proposalEventId, actor: "kernel" },
    ),
  );
  return { verdict: "deny", reason: ledgerBlockReason(hit.entry, hit.detail) };
}
