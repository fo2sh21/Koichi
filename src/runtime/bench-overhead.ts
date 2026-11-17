import { openLog } from "../core/event-log.ts";
import { runGraph } from "../graph/executor.ts";
import { buildDirectGraph, buildReActGraph } from "../graph/nodes.ts";
import { readFileTool } from "../tools/read_file.ts";
import { createRegistry } from "../tools/registry.ts";
import { writeFileTool } from "../tools/write_file.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// One LoopNode is the longest real run: done is run-wide, and caps hold a run to 40 iterations x 16 tools per turn.
const LONG_ITERATIONS = 40;
const LONG_PER_TURN = 16;
const SLOPE_WINDOW = 100;

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
const sorted = (a: number[]) => [...a].sort((x, y) => x - y);

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const db = openLog(":memory:");
const benchTmp = mkdtempSync(join(tmpdir(), "lma-bench-"));
const benchRoot = join(benchTmp, "ws");
const benchStateDir = join(benchTmp, "state");
mkdirSync(benchRoot, { recursive: true });
mkdirSync(benchStateDir, { recursive: true });
const longRoot = join(benchTmp, "long");
mkdirSync(longRoot, { recursive: true });
for (let i = 0; i < LONG_ITERATIONS * LONG_PER_TURN; i++) writeFileSync(join(longRoot, `f${i}.txt`), "x");

const stamps: number[] = [];
const stubRegistry = createRegistry([
  {
    ...readFileTool,
    run: (args) => {
      stamps.push(performance.now());
      return { path: (args as { path: string }).path, content: "x", truncated: false };
    },
  },
  writeFileTool,
]);

const loopSamples: number[] = [];
const directWriteSamples: number[] = [];
const reactSamples: number[] = [];
interface LongRun {
  status: string;
  calls: number;
  deltas: number[];
}

async function longRun(runId: string, stateDir: string | undefined): Promise<LongRun> {
  stamps.length = 0;
  let turn = 0;
  let next = 0;
  const out = await runGraph(
    db,
    runId,
    buildReActGraph({
      id: runId,
      tier: "plan",
      maxIterations: LONG_ITERATIONS,
      declaredEffectClass: "read",
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
    }),
    {
      mode: "build",
      projectRoot: longRoot,
      ...(stateDir ? { stateDir } : {}),
      approvePlan: true,
      registry: stubRegistry,
      maxSteps: 1_000_000,
      modelHandler: () => {
        turn++;
        if (turn === LONG_ITERATIONS) return { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 };
        const proposals = Array.from({ length: LONG_PER_TURN }, () => ({ tool: "read_file", args: { path: `f${next++}.txt` } }));
        return { proposals, stopReason: "continue", tokensIn: 1, tokensOut: 1 };
      },
    },
  );
  return {
    status: out.pauseReason ? `${out.status}:${out.pauseReason}` : out.status,
    calls: stamps.length,
    deltas: stamps.slice(1).map((t, i) => t - stamps[i]),
  };
}

// On-disk budget (decision 2026-11-17): one model turn with one tool call, on a file database under
// synchronous = FULL with a real state dir. Measured between successive model calls.
const DISK_TURNS = 40;
const DISK_RUNS = 5;
async function diskTurns(): Promise<{ status: string; deltas: number[] }> {
  const diskDb = openLog(join(benchTmp, "disk.db"));
  const diskState = join(benchTmp, "disk-state");
  const deltas: number[] = [];
  let status = "succeeded";
  try {
    for (let r = 0; r < DISK_RUNS; r++) {
      const calls: number[] = [];
      let n = 0;
      const out = await runGraph(
        diskDb,
        `disk-${r}`,
        buildReActGraph({
          id: `disk-${r}`,
          tier: "plan",
          maxIterations: DISK_TURNS,
          declaredEffectClass: "read",
          planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
        }),
        {
          mode: "build",
          projectRoot: longRoot,
          stateDir: diskState,
          approvePlan: true,
          registry: stubRegistry,
          maxSteps: 1_000_000,
          modelHandler: () => {
            calls.push(performance.now());
            n++;
            if (n === DISK_TURNS) return { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 };
            return { proposals: [{ tool: "read_file", args: { path: `f${n}.txt` } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 };
          },
        },
      );
      if (out.status !== "succeeded") status = out.status;
      deltas.push(...calls.slice(1).map((t, i) => t - calls[i]));
    }
  } finally {
    diskDb.close();
  }
  return { status, deltas };
}

let kernel: LongRun = { status: "", calls: 0, deltas: [] };
let withStateDir: LongRun = { status: "", calls: 0, deltas: [] };
let disk: { status: string; deltas: number[] } = { status: "", deltas: [] };
try {
  kernel = await longRun("bench-long", undefined);
  withStateDir = await longRun("bench-long-state", benchStateDir);
  disk = await diskTurns();

  for (let i = 0; i < 100; i++) {
    const t0 = performance.now();
    await runGraph(db, `loop-${i}`, buildDirectGraph({ id: `loop-${i}`, tool: "read_file", args: { path: "package.json" } }), {
      mode: "build",
      projectRoot,
    });
    loopSamples.push(performance.now() - t0);
  }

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

  for (let i = 0; i < P2_ITERS; i++) {
    let rturn = 0;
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
        rturn++;
        if (rturn < 3) {
          return {
            proposals: [{ tool: "read_file", args: { path: rturn === 1 ? "package.json" : "tsconfig.json" } }],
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
} finally {
  try {
    rmSync(benchTmp, { recursive: true, force: true });
  } catch {}
}
db.close();

const slope = (d: number[]) => percentile(sorted(d.slice(-SLOPE_WINDOW)), 50) / percentile(sorted(d.slice(0, SLOPE_WINDOW)), 50);
const steps = sorted(kernel.deltas);
const stateSteps = sorted(withStateDir.deltas);
const loops = sorted(loopSamples);
const slopeRatio = slope(kernel.deltas);

console.log(
  JSON.stringify(
    {
      long_run_status: kernel.status,
      long_run_tool_calls: kernel.calls,
      kernel_step_p50_ms: percentile(steps, 50),
      kernel_step_p95_ms: percentile(steps, 95),
      kernel_step_p99_ms: percentile(steps, 99),
      slope_ratio: slopeRatio,
      state_dir_run_status: withStateDir.status,
      state_dir_step_p50_ms: percentile(stateSteps, 50),
      state_dir_slope_ratio: slope(withStateDir.deltas),
      disk_turn_status: disk.status,
      disk_turn_p50_ms: percentile(sorted(disk.deltas), 50),
      disk_turn_p95_ms: percentile(sorted(disk.deltas), 95),
      loop_p50_ms: percentile(loops, 50),
      loop_p95_ms: percentile(loops, 95),
      phase2_direct_write_p50_ms: percentile(sorted(directWriteSamples), 50),
      phase2_direct_write_p95_ms: percentile(sorted(directWriteSamples), 95),
      phase2_react_3turn_p50_ms: percentile(sorted(reactSamples), 50),
      phase2_react_3turn_p95_ms: percentile(sorted(reactSamples), 95),
    },
    null,
    2,
  ),
);

// --gate: on-disk turn p50 <= 15 ms is a tripwire (decisions 2026-11-17). Kernel step p50 < 1 ms (no stateDir; with one, isSecretPath re-resolves the state dir per call, reported separately) is the gate; loop p50 < 3 ms is a tripwire (decisions 2026-11-15);
// late/early step p50 <= 1.5 proves no per-step growth (m0.md M0.5 (c)).
// Only meaningful on an idle machine; CI runs it as a non-blocking signal.
if (process.argv.includes("--gate")) {
  const kernelP50 = percentile(steps, 50);
  const loopP50 = percentile(loops, 50);
  const failures: string[] = [];
  for (const r of [kernel, withStateDir]) {
    if (r.status !== "succeeded") failures.push(`long run ended ${r.status}`);
    if (r.calls < SLOPE_WINDOW * 2) failures.push(`long run made only ${r.calls} tool calls`);
  }
  if (!(kernelP50 < 1)) failures.push(`kernel step p50 ${Number(kernelP50).toFixed(3)} ms >= 1 ms`);
  if (!(loopP50 < 3)) failures.push(`loop p50 ${loopP50.toFixed(3)} ms >= 3 ms`);
  const diskP50 = percentile(sorted(disk.deltas), 50);
  if (disk.status !== "succeeded") failures.push(`disk run ended ${disk.status}`);
  if (!(diskP50 <= 15)) failures.push(`on-disk turn p50 ${Number(diskP50).toFixed(3)} ms > 15 ms`);
  if (!(slopeRatio <= 1.5)) failures.push(`step slope ${Number(slopeRatio).toFixed(2)}x > 1.5x`);
  if (failures.length) {
    console.error(`BENCH GATE FAIL: ${failures.join("; ")}`);
    process.exit(1);
  }
  console.error("BENCH GATE PASS");
}
