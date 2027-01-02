import type { SqlDb as Database } from "../core/sqlite.ts";
import { chainHistory } from "../context/fold/chain.ts";
import type { SkillOpenWho } from "./skill-set.ts";

export interface SkillOpenedEvent {
  name: string;
  hash: string;
  who: SkillOpenWho;
  originalWho: SkillOpenWho;
  args?: string;
}

const VALID_WHO: ReadonlySet<string> = new Set(["model", "user", "compaction"]);

export function readSkillOpenedEvents(db: Database, runId: string): SkillOpenedEvent[] {
  const out: SkillOpenedEvent[] = [];
  const lastDirectWho = new Map<string, SkillOpenWho>();
  for (const ev of chainHistory(db, runId).events) {
    if (ev.kind !== "skill.opened") continue;
    let rec: unknown;
    try {
      rec = JSON.parse(ev.payload);
    } catch {
      continue;
    }
    if (typeof rec !== "object" || rec === null) continue;
    const r = rec as Record<string, unknown>;
    if (typeof r["name"] !== "string" || r["name"].length === 0) continue;
    if (typeof r["hash"] !== "string" || r["hash"].length === 0) continue;
    if (typeof r["who"] !== "string" || !VALID_WHO.has(r["who"])) continue;
    const name = r["name"];
    const hash = r["hash"];
    const who = r["who"] as SkillOpenWho;
    const key = `${name}\0${hash}`;
    if (who !== "compaction") lastDirectWho.set(key, who);
    const args = typeof r["args"] === "string" && r["args"].length > 0 ? r["args"] : undefined;
    out.push({
      name,
      hash,
      who,
      originalWho: lastDirectWho.get(key) ?? who,
      ...(args !== undefined ? { args } : {}),
    });
  }
  return out;
}

export function skillOpenCounts(db: Database, runId: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const ev of readSkillOpenedEvents(db, runId)) {
    counts.set(ev.name, (counts.get(ev.name) ?? 0) + 1);
  }
  return counts;
}

export function latestOpenedSkills(db: Database, runId: string): SkillOpenedEvent[] {
  const byName = new Map<string, SkillOpenedEvent>();
  const events = readSkillOpenedEvents(db, runId);
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (!byName.has(ev.name)) byName.set(ev.name, ev);
  }
  return [...byName.values()];
}
