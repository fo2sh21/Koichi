import type { Verdict } from "../chain-types.ts";

export function reviewerMayAnswer(verdict: Verdict): boolean {
  if (verdict.verdict !== "ask") return false;
  if (verdict.permission?.value !== "review") return false;
  if (verdict.askScope === "policy_file" || verdict.askScope === "amendment") return false;
  if (verdict.askScope === "outside_root" && verdict.classification !== undefined && verdict.classification.readOnly === false) return false;
  return true;
}
