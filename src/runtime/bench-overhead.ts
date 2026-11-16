import { openLog, startRun, appendEvent, budgetStatus } from "../core/event-log.ts";
import { runSlice } from "../executor/executor.ts";
import { runGraph } from "../graph/executor.ts";
import { buildDirectGraph, buildReActGraph } from "../graph/nodes.ts";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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

const benchTmp = mkdtempSync(join(tmpdir(), "lma-bench-p2-"));
const benchRoot = join(benchTmp, "ws");
const benchStateDir = join(benchTmp, "state");
mkdirSync(benchRoot, { recursive: true });
mkdirSync(benchStateDir, { recursive: true });

const directWriteSamples: number[] = [];
const reactSamples: number[] = [];
try {
  const P2_ITERS = 20;
  for (let i = 0; i < P2_ITERS; i++) {
    const manifest = buildDirectGraph({
      id: `bench-direct-${i}`,
      tool: "write_file",
      args: { path: `out-${i}.txt`, content: `payload-${i}` },
    });
    const t0 = performance.now();
    await runGraph(db, `bench-d-${i}`, manifest, {
      mode: "build",
      projectRoot: benchRoot,
      stateDir: benchStateDir,
    });
    directWriteSamples.push(performance.now() - t0);
  }
  directWriteSamples.sort((a, b) => a - b);

  for (let i = 0; i < P2_ITERS; i++) {
    let turn = 0;
    const manifest = buildReActGraph({
      id: `bench-react-${i}`,
      tier: "plan",
      maxIterations: 5,
      declaredEffectClass: "read",
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      verify: { verifierKind: "noop_read_only" },
    });
    const t0 = performance.now();
    await runGraph(db, `bench-r-${i}`, manifest, {
      mode: "build",
      projectRoot,
      stateDir: benchStateDir,
      approvePlan: true,
      modelHandler: () => {
        turn++;
        if (turn < 3) {
          return {
            proposals: [{ tool: "read_file", args: { path: turn === 1 ? "package.json" : "tsconfig.json" } }],
            stopReason: "continue",
            tokensIn: 100,
            tokensOut: 20,
            estimatedCostUsd: 0.0001,
          };
        }
        return {
          finalAnswer: "done",
          stopReason: "completed",
          tokensIn: 100,
          tokensOut: 20,
          estimatedCostUsd: 0.0001,
        };
      },
    });
    reactSamples.push(performance.now() - t0);
  }
  reactSamples.sort((a, b) => a - b);
} finally {
  rmSync(benchTmp, { recursive: true, force: true });
}
const budgetOver = budgetStatus(db, runId).exceeded;
db.close();

console.log(
  JSON.stringify(
    {
      steps: STEPS,
      p50_ms: percentile(samples, 50),
      p95_ms: percentile(samples, 95),
      p99_ms: percentile(samples, 99),
      budget_over: budgetOver,
      loop_p50_ms: percentile(loopSamples, 50),
      loop_p95_ms: percentile(loopSamples, 95),
      phase2_direct_write_p50_ms: percentile(directWriteSamples, 50),
      phase2_direct_write_p95_ms: percentile(directWriteSamples, 95),
      phase2_react_3turn_p50_ms: percentile(reactSamples, 50),
      phase2_react_3turn_p95_ms: percentile(reactSamples, 95),
    },
    null,
    2,
  ),
);

// --gate: kernel steady-state p50 < 1 ms is the gate; loop p50 < 3 ms is a tripwire (decisions 2026-11-15).
// Only meaningful on an idle machine; CI runs it as a non-blocking signal.
if (process.argv.includes("--gate")) {
  const kernelP50 = percentile(samples, 50);
  const loopP50 = percentile(loopSamples, 50);
  const failures: string[] = [];
  if (!(kernelP50 < 1)) failures.push(`kernel p50 ${kernelP50.toFixed(3)} ms >= 1 ms`);
  if (!(loopP50 < 3)) failures.push(`loop p50 ${loopP50.toFixed(3)} ms >= 3 ms`);
  if (failures.length) {
    console.error(`BENCH GATE FAIL: ${failures.join("; ")}`);
    process.exit(1);
  }
  console.error("BENCH GATE PASS");
}
