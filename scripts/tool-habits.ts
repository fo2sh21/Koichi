import { openDatabase, type SqlDb } from "../src/core/sqlite.ts";

type Obj = Record<string, unknown>;
interface Row { id: number; parent_id: number | null; kind: string; payload: string }
interface Outcome { tool: string; path: unknown; ok: boolean }

const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const REREAD_WINDOW = 3;

export function toolHabits(db: SqlDb) {
  const n = {
    runs: 0, calls: 0, edits: 0, editsReread: 0, writes: 0, writesReread: 0, commandTimeouts: 0, commandStalls: 0,
    failureWarnings: 0, runsWithThreeFailuresInARow: 0, runsWithFiveFailuresInARow: 0, longestFailureStreak: 0,
  };
  const finishRun = (outcomes: Outcome[]) => {
    if (outcomes.length === 0) return;
    n.runs++;
    n.calls += outcomes.length;
    let streak = 0;
    let longest = 0;
    outcomes.forEach((o, i) => {
      streak = o.ok ? 0 : streak + 1;
      longest = Math.max(longest, streak);
      if (!o.ok || (o.tool !== "edit_file" && o.tool !== "write_file")) return;
      const reread = outcomes.slice(i + 1, i + 1 + REREAD_WINDOW).some((x) => x.tool === "read_file" && typeof o.path === "string" && x.path === o.path);
      if (o.tool === "edit_file") { n.edits++; if (reread) n.editsReread++; }
      else { n.writes++; if (reread) n.writesReread++; }
    });
    if (longest >= 3) n.runsWithThreeFailuresInARow++;
    if (longest >= 5) n.runsWithFiveFailuresInARow++;
    n.longestFailureStreak = Math.max(n.longestFailureStreak, longest);
  };

  const runs = db.query("SELECT DISTINCT run_id FROM events WHERE kind = 'tool.proposed'").all() as { run_id: string }[];
  const events = db.query(
    "SELECT id, parent_id, kind, payload FROM events WHERE run_id = ? AND kind IN ('tool.proposed','tool.result','tool.denied','loop.warn') ORDER BY seq",
  );
  for (const { run_id } of runs) {
    const proposed = new Map<number, Obj>();
    const outcomes: Outcome[] = [];
    for (const row of events.all(run_id) as Row[]) {
      const p = obj(JSON.parse(row.payload));
      if (row.kind === "tool.proposed") {
        proposed.set(row.id, p);
      } else if (row.kind === "loop.warn") {
        if (p.reason === "repeated_failures_warning") n.failureWarnings++;
      } else {
        const call = proposed.get(Number(p.proposalId ?? row.parent_id)) ?? {};
        const output = obj(p.output);
        if (output.timedOut === true) n.commandTimeouts++;
        if (output.stalled === true) n.commandStalls++;
        outcomes.push({ tool: String(call.tool ?? p.tool), path: obj(call.args).path, ok: row.kind === "tool.result" && p.ok === true });
      }
    }
    finishRun(outcomes);
  }
  return n;
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path) {
    console.error("usage: bun scripts/tool-habits.ts <path to harness.db>");
    process.exit(2);
  }
  const db = openDatabase(path, { readonly: true });
  console.table(toolHabits(db));
  db.close();
}
