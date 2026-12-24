import type { Verdict } from "../chain-types.ts";

export function reviewerMayAnswer(verdict: Verdict): boolean {
  if (verdict.verdict !== "ask") return false;
  if (verdict.permission?.value !== "review") return false;
  if (verdict.askScope === "policy_file" || verdict.askScope === "amendment") return false;
  // Only the fewerStops table sends outside writes to the reviewer; a person who writes "review" in that cell today still gets asked.
  if (verdict.permission.category === "writeOutside" && verdict.permission.source === "default") return true;
  const cls = verdict.classification;
  if (verdict.askScope === "outside_root" && cls !== undefined && cls.readOnly === false && cls.outsideReadOnly !== true && cls.outsideUnclear !== true) return false;
  return true;
}
