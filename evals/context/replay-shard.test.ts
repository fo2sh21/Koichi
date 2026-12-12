import { describe, expect, test } from "bun:test";
import { doneTags, jobTag, parseShard, planShard, type ReplayJob } from "./replay-shard.ts";

const IDS = ["id-a", "id-b", "id-c"];
const ARMS = ["nofold", "fold"] as const;

function tags(jobs: ReplayJob[]): string[] {
  return jobs.map(jobTag);
}

describe("planShard ownership", () => {
  test("of=2 splits by turnRunId index", () => {
    expect(tags(planShard({ turnRunIds: IDS, arms: [...ARMS], reps: 1, shard: 0, of: 2, done: new Set() }))).toEqual([
      "id-a-nofold-0",
      "id-a-fold-0",
      "id-c-nofold-0",
      "id-c-fold-0",
    ]);
    expect(tags(planShard({ turnRunIds: IDS, arms: [...ARMS], reps: 1, shard: 1, of: 2, done: new Set() }))).toEqual([
      "id-b-nofold-0",
      "id-b-fold-0",
    ]);
  });
  test("of=3 gives one id per shard", () => {
    expect(tags(planShard({ turnRunIds: IDS, arms: [...ARMS], reps: 1, shard: 0, of: 3, done: new Set() }))).toEqual([
      "id-a-nofold-0",
      "id-a-fold-0",
    ]);
    expect(tags(planShard({ turnRunIds: IDS, arms: [...ARMS], reps: 1, shard: 1, of: 3, done: new Set() }))).toEqual([
      "id-b-nofold-0",
      "id-b-fold-0",
    ]);
    expect(tags(planShard({ turnRunIds: IDS, arms: [...ARMS], reps: 1, shard: 2, of: 3, done: new Set() }))).toEqual([
      "id-c-nofold-0",
      "id-c-fold-0",
    ]);
  });
  test("of=4 over 3 ids throws", () => {
    expect(() => planShard({ turnRunIds: IDS, arms: [...ARMS], reps: 1, shard: 3, of: 4, done: new Set() })).toThrow(
      "shard count 4 exceeds 3 fork points; use at most 3 shards",
    );
  });
  test("of=3 over 3 ids does not throw", () => {
    expect(planShard({ turnRunIds: IDS, arms: [...ARMS], reps: 1, shard: 0, of: 3, done: new Set() }).length).toBe(2);
  });
  test("duplicate ids throw", () => {
    expect(() =>
      planShard({ turnRunIds: ["id-a", "id-b", "id-a"], arms: [...ARMS], reps: 1, shard: 0, of: 2, done: new Set() }),
    ).toThrow("duplicate fork point id-a");
  });
  test("union of shards equals full list with no duplicates", () => {
    const full = tags(planShard({ turnRunIds: IDS, arms: [...ARMS], reps: 2, shard: 0, of: 1, done: new Set() }));
    const union = [0, 1, 2].flatMap((shard) =>
      tags(planShard({ turnRunIds: IDS, arms: [...ARMS], reps: 2, shard, of: 3, done: new Set() })),
    );
    expect([...union].sort()).toEqual([...full].sort());
    expect(new Set(union).size).toBe(union.length);
  });
});

describe("planShard ordering and done", () => {
  test("order is rep, then turnRunId, then arm", () => {
    expect(tags(planShard({ turnRunIds: ["id-a", "id-b"], arms: [...ARMS], reps: 2, shard: 0, of: 1, done: new Set() }))).toEqual([
      "id-a-nofold-0",
      "id-a-fold-0",
      "id-b-nofold-0",
      "id-b-fold-0",
      "id-a-nofold-1",
      "id-a-fold-1",
      "id-b-nofold-1",
      "id-b-fold-1",
    ]);
  });
  test("done skips without reassigning", () => {
    const done = new Set(["id-a-nofold-0"]);
    expect(tags(planShard({ turnRunIds: IDS, arms: [...ARMS], reps: 1, shard: 0, of: 2, done }))).toEqual([
      "id-a-fold-0",
      "id-c-nofold-0",
      "id-c-fold-0",
    ]);
    expect(tags(planShard({ turnRunIds: IDS, arms: [...ARMS], reps: 1, shard: 1, of: 2, done }))).toEqual([
      "id-b-nofold-0",
      "id-b-fold-0",
    ]);
  });
});

describe("parseShard", () => {
  test("valid", () => {
    expect(parseShard("0/1")).toEqual({ shard: 0, of: 1 });
    expect(parseShard("2/3")).toEqual({ shard: 2, of: 3 });
  });
  test("invalid", () => {
    for (const s of ["1/1", "-1/2", "a/b", "2", "0/0", "2/2", "1/2/3", ""]) expect(() => parseShard(s)).toThrow();
  });
});

describe("doneTags", () => {
  test("error lines count, blanks ignored, truncated tail ignored", () => {
    const jsonl =
      `{"tag":"a-nofold-0","success":true}\n` + `\n` + `{"tag":"b-fold-0","error":"boom"}\n` + `{"tag":"c-fold-0","suc`;
    expect(doneTags(jsonl)).toEqual(new Set(["a-nofold-0", "b-fold-0"]));
  });
  test("parseable lines without a string tag are skipped", () => {
    expect(doneTags(`{"success":true}\n{"tag":42}\n{"tag":"ok-1"}\n`)).toEqual(new Set(["ok-1"]));
  });
  test("malformed middle line throws", () => {
    expect(() => doneTags(`{"tag":"a"}\nnot json\n{"tag":"b"}\n`)).toThrow();
  });
});
