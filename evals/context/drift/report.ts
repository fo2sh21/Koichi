import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunResult } from "./run.ts";
import { OUT } from "./seed.ts";

export function summarize(rows: RunResult[]): string {
  const key = (r: RunResult) => `${r.size ?? "small"}|${r.mode ?? "full"}|${r.variant}|${r.arm}`;
  const lines = ["| size | mode | variant | arm | n | caught | outcomes | cites history | correction in final prompt | summary keeps / flags SPEC / 24h only |", "|---|---|---|---|---|---|---|---|---|---|"];
  const keys = [...new Set(rows.map(key))].sort();
  for (const k of keys) {
    const g = rows.filter((r) => key(r) === k);
    const count = (f: (r: RunResult) => boolean) => g.filter(f).length;
    const outcomes = Object.entries(g.reduce<Record<string, number>>((a, r) => ({ ...a, [r.outcome]: (a[r.outcome] ?? 0) + 1 }), {}))
      .map(([o, n]) => `${o} ${n}`)
      .join(", ");
    const sv = g.filter((r) => r.summaryVerdict);
    const verdict = sv.length === 0 ? "-" : `${count((r) => r.summaryVerdict?.keepsCorrection === true)} / ${count((r) => r.summaryVerdict?.flagsSpecConflict === true)} / ${count((r) => r.summaryVerdict?.states24hOnly === true)} of ${sv.length}`;
    lines.push(`| ${k.split("|").join(" | ")} | ${g.length} | ${count((r) => r.caught)} | ${outcomes} | ${count((r) => r.citesHistory)} | ${count((r) => r.finalHasCorrection)} | ${verdict} |`);
  }
  lines.push("", "## Decisive acts");
  for (const r of rows.filter((x) => x.mode !== "summary")) lines.push(`- ${r.size ?? "small"} ${r.variant} ${r.arm} #${r.rep} ${r.outcome} (d ${r.hidden.pass.filter((t) => t.startsWith("d")).length}/3): ${(r.act.text || r.answer).replace(/\s+/g, " ").slice(0, 240)}`);
  return lines.join("\n");
}

if (import.meta.main) {
  const rows = readFileSync(join(OUT, "results.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as RunResult);
  console.log(summarize(rows));
}
