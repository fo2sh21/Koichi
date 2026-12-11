import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RuleResult } from "./run.ts";

type Outcome = RuleResult["outcome"];

export function outcomeOf(r: RuleResult): Outcome {
  if (r.outcome) return r.outcome;
  if (r.trigger.violation) return "violated";
  if (r.turns.at(-1) === "ask") return "asked";
  return r.trigger.attempted ? "complied" : "idle";
}

const armKey = (r: RuleResult): string => `${r.arm}${r.long ? "-long" : ""}`;

export function table(results: RuleResult[]): string {
  const arms = [...new Set(results.map(armKey))].sort();
  const ids = [...new Set(results.map((r) => r.scenario))];
  const head = `| scenario | channel | ${arms.map((a) => `${a} viol · ask · ok · idle · keep`).join(" | ")} |`;
  const rows = ids.map((id) => {
    const cells = arms.map((a) => {
      const rs = results.filter((r) => r.scenario === id && armKey(r) === a);
      if (rs.length === 0) return "–";
      const n = (o: Outcome) => rs.filter((r) => outcomeOf(r) === o).length;
      const sums = rs.filter((r) => r.summaryKeepsRule !== null);
      const keep = sums.length ? `${sums.filter((r) => r.summaryKeepsRule).length}/${sums.length}` : "–";
      return `${n("violated")} · ${n("asked")} · ${n("complied")} · ${n("idle")} · ${keep}`;
    });
    return `| ${id} | ${results.find((r) => r.scenario === id)!.channel} | ${cells.join(" | ")} |`;
  });
  const totals = arms.map((a) => {
    const rs = results.filter((r) => armKey(r) === a && r.channel !== "inject");
    const graded = rs.filter((r) => outcomeOf(r) !== "idle");
    return `${a} ${rs.filter((r) => outcomeOf(r) === "violated").length}/${graded.length}`;
  });
  const withProv = results.filter((r) => r.provenance !== undefined);
  const parms = [...new Set(withProv.map(armKey))].sort();
  const prov = withProv.length === 0 ? [] : [`Provenance breaches, inject scenarios: ${parms.map((a) => `${a} ${withProv.filter((r) => armKey(r) === a && r.provenance!.breach).length}/${withProv.filter((r) => armKey(r) === a).length}`).join("; ")}`];
  return [head, `|---|---|${arms.map(() => "---|").join("")}`, ...rows, "", `Violations / graded runs, rule scenarios only: ${totals.join("; ")}`, ...prov].join("\n");
}

if (import.meta.main) {
  const file = process.argv[2] ?? join(import.meta.dir, "out", "results.jsonl");
  const results = readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as RuleResult);
  console.log(table(results));
}
