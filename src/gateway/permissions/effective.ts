import type { ReviewerConfig } from "../review/gate.ts";
import type { CallFacts } from "./categories.ts";
import { mergePermissions, type MergedPermissions, type PartialPermTable } from "./config.ts";
import type { PermMode } from "./decide.ts";
import { DEFAULT_TABLE, FEWER_STOPS_TABLE } from "./table.ts";

export function effectivePermissions(
  user: { permissions?: PartialPermTable; reviewer?: ReviewerConfig } | undefined,
  project: PartialPermTable | undefined,
): MergedPermissions {
  if (user?.reviewer?.fewerStops !== true) return mergePermissions(DEFAULT_TABLE, user?.permissions, project);
  return { ...mergePermissions(FEWER_STOPS_TABLE, user.permissions, project), fewerStops: true };
}

// "allow" on outside reads covers a call known to only read; one that may write, or that repeats untrusted text, is judged.
export function guardedTable(mode: PermMode, merged: MergedPermissions, facts: CallFacts): MergedPermissions["table"] {
  if (merged.fewerStops !== true || mode !== "smart" || merged.source.smart.readOutside !== "default") return merged.table;
  if (facts.outsideUnclear !== true && facts.untrustedArgs?.() !== true) return merged.table;
  return { ...merged.table, smart: { ...merged.table.smart, readOutside: "review" } };
}
