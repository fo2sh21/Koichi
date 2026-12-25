import type { SqlDb as Database } from "../../core/sqlite.ts";
import { collectToolCallIds, type TranscriptItem } from "../../core/transcript.ts";
import type { UsedToolCallIds } from "../../providers/parse-tools.ts";
import { chainHops, type ChainHop } from "../../context/fold/hops.ts";

const GENERATED_TURN = /^call(\d+)_/;

function turnOf(id: string): string | undefined {
  return GENERATED_TURN.exec(id)?.[1];
}

/** Every tool call id logged across a run chain, reading only the events added since the last call. */
export class LoggedToolCallIds {
  readonly ids = new Set<string>();
  private readonly turns = new Set<string>();
  private hops: { runId: string; until: number; readTo: number }[] = [];
  // Every turn in [from, to) is taken; ids are never removed, so the next search may start at `to`.
  private taken = { from: 0, to: 0 };

  refresh(db: Database, runId: string): this {
    const hops = chainHops(db, runId);
    if (!this.covers(hops)) {
      this.ids.clear();
      this.turns.clear();
      this.taken = { from: 0, to: 0 };
      this.hops = hops.map((h) => ({ runId: h.runId, until: h.until, readTo: -1 }));
    }
    for (const hop of this.hops) {
      const rows = db
        .query(
          "SELECT seq, payload FROM events WHERE run_id = ? AND seq > ? AND seq < ? AND actor = 'kernel' AND kind IN ('transcript.append', 'transcript.rewrite', 'transcript.seeded')",
        )
        .all(hop.runId, hop.readTo, hop.until) as { seq: number; payload: string }[];
      for (const r of rows) {
        hop.readTo = Math.max(hop.readTo, r.seq);
        this.addPayload(r.payload);
      }
    }
    return this;
  }

  hasTurn(turn: number): boolean {
    return this.turns.has(String(turn));
  }

  nextFreeTurn(start: number): number {
    if (start < this.taken.from || start > this.taken.to) this.taken = { from: start, to: start };
    while (this.hasTurn(this.taken.to)) this.taken.to++;
    return this.taken.to;
  }

  private covers(hops: readonly ChainHop[]): boolean {
    return hops.length === this.hops.length && hops.every((h, i) => h.runId === this.hops[i]!.runId && h.until === this.hops[i]!.until);
  }

  private add(id: string): void {
    this.ids.add(id);
    const turn = turnOf(id);
    if (turn !== undefined) this.turns.add(turn);
  }

  private addPayload(payload: string): void {
    if (!payload.includes("toolCallId")) return;
    let items: unknown;
    try {
      items = (JSON.parse(payload) as { items?: unknown }).items;
    } catch {
      return;
    }
    if (!Array.isArray(items)) return;
    for (const raw of items) {
      const m = raw as { toolCallId?: unknown; toolCallIds?: unknown };
      if (typeof m.toolCallId === "string") this.add(m.toolCallId);
      if (Array.isArray(m.toolCallIds)) {
        for (const id of m.toolCallIds) if (typeof id === "string") this.add(id);
      }
    }
  }
}

const loggedByRun = new WeakMap<object, LoggedToolCallIds>();

/** Ids must differ per turn across the run chain: reusing a generated id after a fold aliases a new result to an old handle. */
export function allocateToolCallIds(
  rc: { db: Database; runId: string },
  items: readonly TranscriptItem[],
): { idPrefix: string; usedIds: UsedToolCallIds } {
  let logged = loggedByRun.get(rc);
  if (logged === undefined) loggedByRun.set(rc, (logged = new LoggedToolCallIds()));
  logged.refresh(rc.db, rc.runId);
  const loggedIds = logged.ids;
  const sentIds = collectToolCallIds(items);
  const sentTurns = new Set<string>();
  for (const id of sentIds) {
    const turn = turnOf(id);
    if (turn !== undefined) sentTurns.add(turn);
  }
  let turn = logged.nextFreeTurn(items.filter((i) => i.kind === "assistant").length);
  while (sentTurns.has(String(turn))) turn = logged.nextFreeTurn(turn + 1);
  return { idPrefix: `call${turn}`, usedIds: { has: (id) => sentIds.has(id) || loggedIds.has(id) } };
}
