import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import {
  connectSocket,
  createSession,
  requireLocalCredential,
  type DaemonClient,
} from "../src/client/index.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { scripted } from "../tests/scripted-provider.ts";

const INFO = { name: "measure-replay", version: "0", kind: "human" } as const;
const TARGET = 10_000;
const RUNS = 5;
const TIMEOUT_MS = 60_000;

function stats(xs: number[]): { min: number; median: number; p95: number; max: number } {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number): number => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]!;
  return { min: s[0]!, median: q(0.5), p95: q(0.95), max: s[s.length - 1]! };
}

async function collectEvents(client: DaemonClient, want: number): Promise<number> {
  let got = 0;
  const t0 = performance.now();
  for await (const n of client.notifications()) {
    if (n.method === "event") {
      got++;
      if (got >= want) return got;
    }
    if (performance.now() - t0 > TIMEOUT_MS) throw new Error(`replay timed out at ${got}/${want}`);
  }
  return got;
}

const base = mkdtempSync(join(tmpdir(), "m38-replay-"));
const root = join(base, "proj");
const stateDir = join(base, "state");
mkdirSync(root, { recursive: true });
mkdirSync(stateDir, { recursive: true });

const db = openLog(":memory:");
const provider = scripted([{ finalAnswer: "unused", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
const daemon = await startDaemon({ stateDir, db, providerFactory: () => provider, pollMs: 25 });

try {
  const setup = await connectSocket(daemon.endpoint, { ...INFO }, { credential: () => requireLocalCredential(stateDir) });
  const created = await createSession(setup, { projectRoot: root, mode: "build" });
  const sessionId = created.session.sessionId as string;
  await setup.close();

  const tSeed0 = performance.now();
  const line =
    "The handler aggregates buffered deltas, projects them through the transcript view, and fans out one notification per event row.";
  for (let i = 0; i < TARGET; i++) {
    appendTranscript(db, sessionId, [
      { source: "model", item: { kind: "assistant", text: `${line} #${i}`, reasoning: [], toolCalls: [] } },
    ]);
  }
  const seedMs = performance.now() - tSeed0;

  const probe = await connectSocket(daemon.endpoint, { ...INFO }, { credential: () => requireLocalCredential(stateDir) });
  await probe.request("sessions.subscribe", { sessionId });
  const total = await collectEvents(probe, TARGET);
  await probe.close();
  const overhead = total - TARGET;

  const runs: number[] = [];
  for (let r = 0; r < RUNS; r++) {
    const client = await connectSocket(daemon.endpoint, { ...INFO }, { credential: () => requireLocalCredential(stateDir) });
    try {
      const t0 = performance.now();
      await client.request("sessions.subscribe", { sessionId });
      await collectEvents(client, TARGET + overhead);
      runs.push(performance.now() - t0);
    } finally {
      await client.close();
    }
  }

  const s = stats(runs);
  const round = (v: number): number => Math.round(v * 100) / 100;
  console.log(
    JSON.stringify({
      budget: 3,
      unit: "ms",
      runs: runs.map(round),
      min: round(s.min),
      median: round(s.median),
      p95: round(s.p95),
      max: round(s.max),
      limit: 1000,
      pass: s.p95 < 1000,
      detail: { events: TARGET, overheadEvents: overhead, seedMs: round(seedMs), transport: "socket", pollMs: 25 },
    }),
  );
} finally {
  await daemon.close();
  rmSync(base, { recursive: true, force: true });
}
