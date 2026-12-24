import type { Verdict } from "../chain-types.ts";

export function reviewerMayAnswer(verdict: Verdict): boolean {
  if (verdict.verdict !== "ask") return false;
  if (verdict.permission?.value !== "review") return false;
  if (verdict.askScope === "policy_file" || verdict.askScope === "amendment") return false;
  const cls = verdict.classification;
  if (verdict.askScope === "outside_root" && cls !== undefined && cls.readOnly === false && cls.outsideReadOnly !== true && cls.outsideUnclear !== true) return false;
  return true;
}
