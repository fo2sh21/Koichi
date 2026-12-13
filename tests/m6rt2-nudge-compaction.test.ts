import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { todoTool } from "../src/tools/todo.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const loop: GraphManifestSpec = {
  id: "nudge-compaction-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

const SUMMARY_TEXT = [
  "## Goal",
  "Continue the probe.",
  "## Done",
  "Nothing material.",
  "## Decisions",
  "None.",
  "## Files touched",
  "None.",
  "## Failed attempts",
  "None.",
  "## Open problems",
  "None.",
  "## Next",
  "Continue the probe.",
].join("\n");

test("a counted open-todo nudge reaches the model even when compaction runs first", async () => {
  const base = mkdtempSync(join(tmpdir(), "repro-nudge-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const profile = { ...OPENCODE_GO, passBack: "none" as const, governor: { effectiveWindow: 6000 } };
  const registry = createRegistry([todoTool]);
  const filler = "x".repeat(12000);
  let loopTurns = 0;
  const prompts: string[] = [];
  const provider = createStubProvider((req) => {
    const body = JSON.stringify(req.body);
    if (body.includes("Write a summary of the conversation")) return stubTurn({ text: SUMMARY_TEXT });
    if (req.toolNames.length === 0) return stubTurn({ text: SUMMARY_TEXT });
    const lt = loopTurns++;
    prompts.push(body);
    if (lt === 0) return stubTurn({ calls: [{ id: "t1", name: "todo", args: { items: [{ content: "Task A", status: "pending" }] } }] });
    if (lt === 1) return stubTurn({ text: `stopping early ${filler}` });
    if (lt === 2) return stubTurn({ text: `stopping again ${filler}` });
    return stubTurn({ text: `final stop ${filler}` });
  });

  const db = openLog(":memory:");
  try {
    const out = await runGraph(db, "r1", loop, { mode: "build", projectRoot: root, stateDir, provider, profile, registry });
    const events = readRun(db, "r1");
    const nudges = events.filter((e) => e.kind === "turn.open_todos_nudge");
    expect(nudges.length).toBe(2);
    expect(out.status).toBe("done_unverified");
    const delivered = prompts.some((p) => p.includes("these todo items are still open"));
    expect(delivered).toBe(true);
  } finally {
    db.close();
  }
});
