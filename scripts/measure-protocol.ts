import { performance } from "node:perf_hooks";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import { DeltaParams, EventParams } from "../src/protocol/events.ts";

interface BudgetLine {
  budget: number;
  unit: string;
  runs: number[];
  min: number;
  median: number;
  p95: number;
  max: number;
  limit: number;
  pass: boolean;
  detail?: Record<string, unknown>;
}

function stats(xs: number[]): { min: number; median: number; p95: number; max: number } {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number): number => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]!;
  return { min: s[0]!, median: q(0.5), p95: q(0.95), max: s[s.length - 1]! };
}

const SID = "0123456789abcdef";
const TURN = "turn-seed-0001";
const ITEM = "item-0001";
const CHUNK = " and then the handler returns the aggregated result";

const deltaParams = { sessionId: SID, turnId: TURN, itemId: ITEM, stream: "text", chunk: CHUNK } as const;
const deltaLine = encodeMessage({ jsonrpc: "2.0", method: "delta", params: deltaParams });
const eventLine = encodeMessage({
  jsonrpc: "2.0",
  method: "event",
  params: {
    sessionId: SID,
    cursor: 9999,
    at: new Date().toISOString(),
    item: { type: "assistant_message", turnId: TURN, itemId: ITEM, text: CHUNK },
  },
});

function timeDeltaPath(iters: number): number {
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) {
    const dec = createLineDecoder();
    const out = dec.push(deltaLine);
    if (out.length !== 1 || !out[0]!.ok) throw new Error("delta decode failed");
    DeltaParams.parse((out[0]!.ok ? (out[0] as { ok: true; message: unknown }).message as Record<string, unknown> : {}).params);
  }
  return ((performance.now() - t0) / iters) * 1000;
}

function timeEventPath(iters: number): number {
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) {
    const dec = createLineDecoder();
    const out = dec.push(eventLine);
    if (out.length !== 1 || !out[0]!.ok) throw new Error("event decode failed");
    EventParams.parse((out[0]!.ok ? (out[0] as { ok: true; message: unknown }).message as Record<string, unknown> : {}).params);
  }
  return ((performance.now() - t0) / iters) * 1000;
}

const ITERS = 2000;
timeDeltaPath(200);
timeEventPath(200);
const RUNS = 7;
const runs: number[] = [];
for (let r = 0; r < RUNS; r++) runs.push(timeDeltaPath(ITERS));
const eventMean = timeEventPath(ITERS);
const s = stats(runs);
const line: BudgetLine = {
  budget: 5,
  unit: "us",
  runs: runs.map((v) => Math.round(v * 100) / 100),
  min: Math.round(s.min * 100) / 100,
  median: Math.round(s.median * 100) / 100,
  p95: Math.round(s.p95 * 100) / 100,
  max: Math.round(s.max * 100) / 100,
  limit: 1000,
  pass: s.p95 < 1000,
  detail: {
    path: "encodeMessage + createLineDecoder.push + DeltaParams.parse per token delta",
    eventPathMeanUs: Math.round(eventMean * 100) / 100,
    itersPerRun: ITERS,
    typicalInterTokenGapUs: "10000-50000",
  },
};
console.log(JSON.stringify(line));
