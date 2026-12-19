import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { effectiveCodeGraph, parseCodeGraph } from "../src/config/code-graph-config.ts";
import { runGraph } from "../src/graph/executor.ts";
import { LIST_CHECK_NOTE } from "../src/graph/engine/list-check-nudge.ts";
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
  const base = mkdtempSync(join(tmpdir(), "nudge-list-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

const loop = (prompt: string): GraphManifestSpec => ({
  id: "nudge-list-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", prompt, maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

const profile = { ...OPENCODE_GO, passBack: "none" as const };
const registry = createRegistry([todoTool]);
const listAnswer = "Found these:\n- one\n- two\n- three";
const flag = effectiveCodeGraph(parseCodeGraph("cfg", { listCheck: true }, []), undefined);
const opts = (root: string, stateDir: string, provider: ReturnType<typeof createStubProvider>, enabled = true) => ({
  mode: "build" as const,
  projectRoot: root,
  stateDir,
  provider,
  profile,
  registry,
  ...(enabled ? { codeGraph: flag } : {}),
});

test("fires once on an every-X request with a 3-item list answer", async () => {
  const { root, stateDir } = scratch();
  const db = openLog(":memory:");
  const provider = createStubProvider(() => stubTurn({ text: listAnswer }));
  const out = await runGraph(db, "list-once", loop("List every widget in the project."), opts(root, stateDir, provider));
  const events = readRun(db, "list-once");
  db.close();
  expect(out.status).toBe("succeeded");
  expect(events.filter((e) => e.kind === "turn.list_check_nudge")).toHaveLength(1);
  expect(provider.requests).toHaveLength(2);
  expect(JSON.stringify(provider.requests[1]!.body)).toContain(LIST_CHECK_NOTE);
});

test("does not fire without the flag", async () => {
  const { root, stateDir } = scratch();
  const db = openLog(":memory:");
  const provider = createStubProvider(() => stubTurn({ text: listAnswer }));
  await runGraph(db, "list-nof", loop("List every widget in the project."), opts(root, stateDir, provider, false));
  const events = readRun(db, "list-nof");
  db.close();
  expect(events.filter((e) => e.kind === "turn.list_check_nudge")).toHaveLength(0);
  expect(provider.requests).toHaveLength(1);
});

test("does not fire without enumeration words", async () => {
  const { root, stateDir } = scratch();
  const db = openLog(":memory:");
  const provider = createStubProvider(() => stubTurn({ text: listAnswer }));
  await runGraph(db, "list-nowords", loop("Describe the widgets in the project."), opts(root, stateDir, provider));
  const events = readRun(db, "list-nowords");
  db.close();
  expect(events.filter((e) => e.kind === "turn.list_check_nudge")).toHaveLength(0);
  expect(provider.requests).toHaveLength(1);
});

test("does not fire with fewer than 3 list items", async () => {
  const { root, stateDir } = scratch();
  const db = openLog(":memory:");
  const provider = createStubProvider(() => stubTurn({ text: "Found these:\n- one\n2. two" }));
  await runGraph(db, "list-short", loop("List every widget in the project."), opts(root, stateDir, provider));
  const events = readRun(db, "list-short");
  db.close();
  expect(events.filter((e) => e.kind === "turn.list_check_nudge")).toHaveLength(0);
  expect(provider.requests).toHaveLength(1);
});

test("does not fire a second time", async () => {
  const { root, stateDir } = scratch();
  const db = openLog(":memory:");
  const provider = createStubProvider(() => stubTurn({ text: listAnswer }));
  await runGraph(db, "list-twice", loop("List all widgets in the project."), opts(root, stateDir, provider));
  const events = readRun(db, "list-twice");
  db.close();
  expect(events.filter((e) => e.kind === "turn.list_check_nudge")).toHaveLength(1);
  expect(provider.requests).toHaveLength(2);
});

test("does not fire when the open-todo nudge fired", async () => {
  const { root, stateDir } = scratch();
  const db = openLog(":memory:");
  const bodies: string[] = [];
  const provider = createStubProvider((req, turn) => {
    bodies.push(JSON.stringify(req.body));
    if (turn === 0) return stubTurn({ calls: [{ id: "t1", name: "todo", args: { items: [{ content: "Check widgets", status: "in_progress" }] } }] });
    if (turn === 1) return stubTurn({ text: listAnswer });
    if (turn === 2) return stubTurn({ calls: [{ id: "t2", name: "todo", args: { items: [{ content: "Check widgets", status: "done" }] } }] });
    return stubTurn({ text: "All widgets checked." });
  });
  await runGraph(db, "list-todo", loop("List every widget in the project."), opts(root, stateDir, provider));
  const events = readRun(db, "list-todo");
  db.close();
  expect(events.filter((e) => e.kind === "turn.open_todos_nudge")).toHaveLength(1);
  expect(events.filter((e) => e.kind === "turn.list_check_nudge")).toHaveLength(0);
  expect(bodies[2]).toContain("these todo items are still open");
  expect(bodies[2]).not.toContain(LIST_CHECK_NOTE);
});
