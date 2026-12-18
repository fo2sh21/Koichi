import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });

const manifest: GraphManifestSpec = {
  id: "lane-c-repeat",
  version: "1.0.0",
  tier: "auto",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "process_spawn", maxIterations: 20, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
} as GraphManifestSpec;

// da1b674aa9817b99-t1-fold-0: 5 identical run_cmd greps (5740..5773), loop.warn 5760 at count 3,
// run.failed 5779 repeated_call. No transcript note was appended in that window.
test("before the repeated_call breaker stops the run, the model is told it is repeating (run_cmd)", async () => {
  const base = mkdtempSync(join(tmpdir(), "lane-c-rep-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "aaa\n");
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const bodies: string[] = [];
  const provider = scripted(async (_turn, req) => {
    const msgs = ((req.body as { messages?: { role: string; content: unknown }[] }).messages ?? []).filter((m) => m.role === "user" || m.role === "tool").map((m) => JSON.stringify(m.content));
    bodies.push(msgs.slice(1).join("\n"));
    return { proposals: [{ tool: "run_cmd", args: { command: "git --version" } }], stopReason: "continue" as const };
  });
  const db = openLog(":memory:");
  try {
    const out = await runGraph(db, "lane-c-repeat", manifest, { mode: "build", projectRoot: root, stateDir, provider });
    const events = readRun(db, "lane-c-repeat");
    const warned = events.some((e) => e.kind === "loop.warn" && String(e.payload).includes("repeated_call_warning"));
    const results = events.filter((e) => e.kind === "tool.result").length;
    const seenByModel = bodies.some((b) => /repeat|same (command|arguments)|already (ran|have)|identical/i.test(b));
    expect({ status: out.status, reason: out.reason, results, warned }).toMatchObject({ status: "failed", reason: "repeated_call", warned: true });
    expect({ seenByModel, requests: bodies.length }).toMatchObject({ seenByModel: true });
  } finally {
    db.close();
  }
});
