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

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "wa2-todo-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

const loop: GraphManifestSpec = {
  id: "wa2-todo-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

const profile = { ...OPENCODE_GO, passBack: "none" as const };
const registry = createRegistry([todoTool]);

async function runWithTodos(runId: string, items: { content: string; status: string }[]) {
  const { root, stateDir } = scratch();
  const db = openLog(":memory:");
  const provider = createStubProvider((_req, turn) =>
    turn === 0 ? stubTurn({ calls: [{ id: "t1", name: "todo", args: { items } }] }) : stubTurn({ text: "done" }),
  );
  const out = await runGraph(db, runId, loop, { mode: "build", projectRoot: root, stateDir, provider, profile, registry });
  const kinds = readRun(db, runId).map((e) => e.kind);
  const unverified = readRun(db, runId).find((e) => e.kind === "run.done_unverified");
  db.close();
  return { out, kinds, unverified };
}

test("a stop with an in_progress todo ends done_unverified listing it", async () => {
  const r = await runWithTodos("wa2-open", [
    { content: "Build files", status: "done" },
    { content: "Verify assignment passes", status: "in_progress" },
  ]);
  expect(r.out.status).toBe("done_unverified");
  expect(r.kinds).not.toContain("run.completed");
  expect(JSON.stringify(r.unverified?.payload)).toContain("Verify assignment passes");
});

test("a stop with every todo done still succeeds", async () => {
  const r = await runWithTodos("wa2-closed", [{ content: "Build files", status: "done" }]);
  expect(r.out.status).toBe("succeeded");
  expect(r.kinds).toContain("run.completed");
});
