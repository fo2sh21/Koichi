import type { ReplayArm } from "./replay-arms.ts";

export interface ReplayJob {
  turnRunId: string;
  arm: ReplayArm;
  rep: number;
}

export function jobTag(j: ReplayJob): string {
  return `${j.turnRunId}-${j.arm}-${j.rep}`;
}

export function parseShard(s: string): { shard: number; of: number } {
  const parts = s.split("/");
  if (parts.length !== 2) throw new Error(`invalid shard "${s}"; want "k/n"`);
  const [ks, ns] = parts as [string, string];
  if (!/^-?\d+$/.test(ks) || !/^-?\d+$/.test(ns)) throw new Error(`invalid shard "${s}"; want "k/n"`);
  const shard = Number(ks);
  const of = Number(ns);
  if (of < 1 || shard < 0 || shard >= of) throw new Error(`invalid shard "${s}"; want 0 <= k < n, n >= 1`);
  return { shard, of };
}

export function planShard(o: {
  turnRunIds: string[];
  arms: ReplayArm[];
  reps: number;
  shard: number;
  of: number;
  done: Set<string>;
}): ReplayJob[] {
  if (o.of > o.turnRunIds.length)
    throw new Error(`shard count ${o.of} exceeds ${o.turnRunIds.length} fork points; use at most ${o.turnRunIds.length} shards`);
  const seen = new Set<string>();
  for (const id of o.turnRunIds) {
    if (seen.has(id)) throw new Error(`duplicate fork point ${id}`);
    seen.add(id);
  }
  const owned = o.turnRunIds.filter((_, i) => i % o.of === o.shard);
  const jobs: ReplayJob[] = [];
  for (let rep = 0; rep < o.reps; rep++) {
    for (const turnRunId of owned) {
      for (const arm of o.arms) {
        const job: ReplayJob = { turnRunId, arm, rep };
        if (!o.done.has(jobTag(job))) jobs.push(job);
      }
    }
  }
  return jobs;
}

export function doneTags(jsonl: string): Set<string> {
  const tags = new Set<string>();
  if (jsonl === "") return tags;
  const endsNewline = jsonl.endsWith("\n");
  const parts = jsonl.split("\n");
  const body = endsNewline ? parts.slice(0, -1) : parts;
  for (let i = 0; i < body.length; i++) {
    const line = body[i] as string;
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (!endsNewline && i === body.length - 1) continue;
      throw new Error(`malformed jsonl line ${i + 1}`);
    }
    if (typeof (parsed as { tag?: unknown }).tag === "string") tags.add((parsed as { tag: string }).tag);
  }
  return tags;
}

function carriesResult(parsed: unknown): boolean {
  return (
    typeof parsed === "object" &&
    parsed !== null &&
    ("success" in parsed || "status" in parsed)
  );
}

export function errorTags(jsonl: string): Set<string> {
  const tags = new Set<string>();
  if (jsonl === "") return tags;
  const endsNewline = jsonl.endsWith("\n");
  const parts = jsonl.split("\n");
  const body = endsNewline ? parts.slice(0, -1) : parts;
  for (let i = 0; i < body.length; i++) {
    const line = body[i] as string;
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (!endsNewline && i === body.length - 1) continue;
      throw new Error(`malformed jsonl line ${i + 1}`);
    }
    if (typeof (parsed as { tag?: unknown }).tag === "string" && !carriesResult(parsed)) {
      tags.add((parsed as { tag: string }).tag);
    }
  }
  return tags;
}

export function resultTags(jsonl: string): Set<string> {
  const tags = new Set<string>();
  if (jsonl === "") return tags;
  const endsNewline = jsonl.endsWith("\n");
  const parts = jsonl.split("\n");
  const body = endsNewline ? parts.slice(0, -1) : parts;
  for (let i = 0; i < body.length; i++) {
    const line = body[i] as string;
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (!endsNewline && i === body.length - 1) continue;
      throw new Error(`malformed jsonl line ${i + 1}`);
    }
    if (typeof (parsed as { tag?: unknown }).tag === "string" && carriesResult(parsed)) {
      tags.add((parsed as { tag: string }).tag);
    }
  }
  return tags;
}

export function resumeDone(jsonl: string): Set<string> {
  const done = doneTags(jsonl);
  const results = resultTags(jsonl);
  for (const tag of errorTags(jsonl)) if (!results.has(tag)) done.delete(tag);
  return done;
}
