import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { localProfile } from "../src/providers/profiles.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { catalogExecOpts } from "../src/tools/code-graph-registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function validSummary(): string {
  return ["## Goal", "g", "## Done", "d", "## Decisions", "c", "## Files touched", "big.txt", "## Failed attempts", "n", "## Open problems", "o", "## Next", "x"].join("\n");
}

function lastText(req: CompiledRequest): string {
  const msgs = (req.body as { messages?: Record<string, unknown>[] }).messages ?? [];
  const last = msgs[msgs.length - 1];
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  if (Array.isArray(last.content)) return (last.content as Record<string, unknown>[]).map((b) => String(b.text ?? "")).join("\n");
  return "";
}

function makeProvider(autoPin: "fatal" | "ok", counts: { autoPin: number }): Provider {
  let turn = 0;
  return {
    id: "stub",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "omit-as-run", wire: "anthropic" },
    async *send(req: CompiledRequest): AsyncIterable<StreamEvent> {
      const txt = lastText(req);
      if (txt.includes("Write a summary of the conversation")) {
        yield { type: "text", delta: validSummary() };
        yield { type: "usage", usage: { inputTokens: 300, outputTokens: 50 } };
        yield { type: "finish", reason: "stop" };
        return;
      }
      const body = req.body as { tools?: unknown[] };
      if (!body.tools || body.tools.length === 0) {
        counts.autoPin++;
        if (autoPin === "fatal") {
          yield { type: "error", kind: "auth", message: "fatal during auto_pin", fallbackEligible: false, attempts: 1 };
          return;
        }
        yield { type: "text", delta: JSON.stringify({ pins: [] }) };
        yield { type: "usage", usage: { inputTokens: 100, outputTokens: 10 } };
        yield { type: "finish", reason: "stop" };
        return;
      }
      turn++;
      yield { type: "tool_call", index: 0, id: `c_${turn}`, name: "read_file", args: { path: "big.txt" } };
      yield { type: "usage", usage: { inputTokens: 5000 * turn, outputTokens: 30 } };
      yield { type: "finish", reason: "tool_calls" };
    },
  };
}

const manifest: GraphManifestSpec = {
  id: "autopin-fatal",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 8, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

async function run(runId: string, autoPin: "fatal" | "ok") {
  const base = mkdtempSync(join(tmpdir(), "rt8m-autopin-"));
  dirs.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(root, "big.txt"), "B".repeat(16_000));
  const db = openLog(":memory:");
  const cg = effectiveCodeGraph({ autoPin: true }, undefined);
  const { registry, codeGraph } = catalogExecOpts(defaultCatalog(), cg);
  const counts = { autoPin: 0 };
  const outcome = await runGraph(db, runId, manifest, {
    mode: "build",
    projectRoot: root,
    stateDir: state,
    registry,
    codeGraph,
    profile: localProfile("http://127.0.0.1:1", {
      wire: "anthropic",
      passBack: "omit-as-run",
      sessionHeader: "x-sess-id",
      governor: { effectiveWindow: 15_000, softWindow: 12_000 },
    }),
    provider: makeProvider(autoPin, counts),
  });
  return { db, outcome, counts };
}

test("fatal auto-pin error still records compaction and session rotation, and stops the run", async () => {
  const { db, outcome, counts } = await run("ap-1", "fatal");
  try {
    expect(counts.autoPin).toBeGreaterThan(0);
    const evs = readRun(db, "ap-1");
    const compactRewrites = evs.filter((e) => e.kind === "transcript.rewrite" && e.payload.includes('"kind":"compaction"')).length;
    const compacted = evs.filter((e) => e.kind === "governor.compacted");
    expect(compactRewrites).toBeGreaterThan(0);
    expect(compacted.length).toBeGreaterThan(0);
    const payload = JSON.parse(compacted[0]!.payload) as { sessionId?: string };
    expect(typeof payload.sessionId).toBe("string");
    expect(outcome.status).not.toBe("succeeded");
  } finally {
    db.close();
  }
});

test("successful auto-pin still runs after compaction is recorded", async () => {
  const { db, counts } = await run("ap-2", "ok");
  try {
    expect(counts.autoPin).toBeGreaterThan(0);
    const evs = readRun(db, "ap-2");
    expect(evs.some((e) => e.kind === "governor.compacted")).toBe(true);
    expect(evs.some((e) => e.kind === "ledger.scanned")).toBe(true);
  } finally {
    db.close();
  }
});
