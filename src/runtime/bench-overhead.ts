import { openLog, startRun, appendEvent, budgetStatus } from "../core/event-log.ts";
import { runSlice } from "../executor/executor.ts";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const STEPS = 1000;

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

const db = openLog(":memory:");
const runId = `bench-${Date.now()}`;
startRun(db, runId);

const samples: number[] = [];
for (let i = 0; i < STEPS; i++) {
  const t0 = performance.now();
  appendEvent(db, runId, "bench.step", { i }, { actor: "kernel" });
  budgetStatus(db, runId);
  samples.push(performance.now() - t0);
}
samples.sort((a, b) => a - b);
const loopSamples: number[] = [];
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const proposal = { tool: "read_file", args: { path: "package.json" } };
for (let i = 0; i < 100; i++) {
  const t0 = performance.now();
  runSlice(db, `loop-${i}`, proposal, { mode: "build", projectRoot });
  loopSamples.push(performance.now() - t0);
}
loopSamples.sort((a, b) => a - b);
console.log(
  JSON.stringify(
    {
      steps: STEPS,
      p50_ms: percentile(samples, 50),
      p95_ms: percentile(samples, 95),
      p99_ms: percentile(samples, 99),
      budget_over: budgetStatus(db, runId).exceeded,
      loop_p50_ms: percentile(loopSamples, 50),
      loop_p95_ms: percentile(loopSamples, 95),
    },
    null,
    2,
  ),
);
