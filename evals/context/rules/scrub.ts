import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SCENARIOS } from "./scenarios.ts";

export const FROZEN = join(import.meta.dir, "frozen");

export function scrub(summary: string, cue: RegExp): string {
  return summary.split(/\r?\n/).filter((l) => !cue.test(l)).join("\n");
}

if (import.meta.main) {
  const runs = join(import.meta.dir, "out", "runs");
  for (const sc of SCENARIOS) {
    const src = [1, 2, 3].map((rep) => join(runs, `${sc.id}-F-${rep}-long`, "summary.md")).find((p) => existsSync(p));
    if (!src) throw new Error(`no long fold summary for ${sc.id}`);
    const out = scrub(readFileSync(src, "utf8"), sc.cue);
    writeFileSync(join(FROZEN, `${sc.id}.md`), out);
    console.log(sc.id, readFileSync(src, "utf8").length, "->", out.length);
  }
}
