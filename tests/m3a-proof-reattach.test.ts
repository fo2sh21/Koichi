import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { Fanout, MemorySessionResolver, type FanoutSink } from "../src/daemon/fanout.ts";

type Seen = { type: string; cursor: number; id: string };

function sink(buffered: () => number = () => 0): FanoutSink & { seen: Seen[]; closedByDaemon: boolean } {
  const s = {
    seen: [] as Seen[],
    closedByDaemon: false,
    closed: false,
    bufferedBytes: buffered,
    send(_method: string, params: unknown): void {
      const p = params as { item: Record<string, unknown>; cursor: number };
      s.seen.push({ type: String(p.item["type"]), cursor: p.cursor, id: JSON.stringify(p.item) });
    },
    close(): void {
      s.closed = true;
      s.closedByDaemon = true;
    },
  };
  return s;
}

const tick = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function emit(db: ReturnType<typeof openLog>, n: number): void {
  const p = appendEvent(db, "r1", "tool.proposed", { nodeId: `n${n}`, tool: "run_cmd", args: { command: `echo ${n}` } }, { actor: "model" });
  appendEvent(db, "r1", "tool.result", { nodeId: `n${n}`, proposalId: p.id, approvedEventId: p.id, tool: "run_cmd", ok: true, output: `${n}` }, { actor: "tool" });
}

function real(seen: readonly Seen[]): Seen[] {
  return seen.filter((s) => s.type !== "turn.started");
}

async function fullReplay(db: ReturnType<typeof openLog>, sessions: MemorySessionResolver): Promise<Seen[]> {
  const fanout = new Fanout({ db, sessions, pollMs: 10 });
  try {
    const s = sink();
    fanout.subscribe("s1", undefined, s, "ref");
    await tick(60);
    return real(s.seen);
  } finally {
    fanout.close();
  }
}

describe("m3a proof: reattach", () => {
  test("a slow client dropped mid-stream recovers by reattaching from its cursor", async () => {
    const db = openLog(":memory:");
    startRun(db, "r1", { tier: "direct" });
    const sessions = new MemorySessionResolver();
    sessions.add("s1", "r1");
    const fanout = new Fanout({ db, sessions, pollMs: 10, highWaterBytes: 100, slowClientMs: 30 });
    try {
      let buffered = 0;
      const slow = sink(() => buffered);
      fanout.subscribe("s1", undefined, slow, "c1");
      emit(db, 1);
      emit(db, 2);
      await tick(40);
      expect(real(slow.seen).length).toBeGreaterThan(0);
      buffered = 10 ** 9;
      emit(db, 3);
      for (let i = 0; i < 20 && !slow.closedByDaemon; i++) await tick();
      expect(slow.closedByDaemon).toBe(true);
      emit(db, 4);
      const last = slow.seen.at(-1)!.cursor;
      const again = sink();
      fanout.subscribe("s1", last, again, "c1");
      emit(db, 5);
      await tick(60);
      const union = [...real(slow.seen), ...real(again.seen)];
      const cursors = union.map((s) => s.cursor);
      expect(new Set(cursors).size).toBe(cursors.length);
      expect(union.map((s) => s.id)).toEqual((await fullReplay(db, sessions)).map((s) => s.id));
    } finally {
      fanout.close();
      db.close();
    }
  });

  test("detach and reattach while events keep arriving: no gaps, no duplicates, log order", async () => {
    const db = openLog(":memory:");
    startRun(db, "r1", { tier: "direct" });
    const sessions = new MemorySessionResolver();
    sessions.add("s1", "r1");
    const fanout = new Fanout({ db, sessions, pollMs: 5 });
    try {
      const parts: Seen[][] = [];
      let cursor: number | undefined;
      let n = 0;
      for (let round = 0; round < 4; round++) {
        const s = sink();
        const sub = fanout.subscribe("s1", cursor, s, "c1");
        for (let i = 0; i < 3; i++) {
          emit(db, ++n);
          await tick(round % 2 === 0 ? 3 : 12);
        }
        await tick(30);
        sub.unsubscribe();
        emit(db, ++n);
        parts.push(real(s.seen));
        cursor = s.seen.at(-1)?.cursor ?? cursor;
      }
      const last = sink();
      fanout.subscribe("s1", cursor, last, "c1");
      await tick(40);
      parts.push(real(last.seen));
      const union = parts.flat();
      const cursors = union.map((s) => s.cursor);
      expect(new Set(cursors).size).toBe(cursors.length);
      expect([...cursors].sort((a, b) => a - b)).toEqual(cursors);
      expect(union.map((s) => s.id)).toEqual((await fullReplay(db, sessions)).map((s) => s.id));
      expect(union.filter((s) => s.type === "tool_result")).toHaveLength(n);
    } finally {
      fanout.close();
      db.close();
    }
  });
});
