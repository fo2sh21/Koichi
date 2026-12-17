import { afterAll, expect, test } from "bun:test";
import { openTodoNote } from "../src/graph/engine/open-todo-nudge.ts";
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
  const base = mkdtempSync(join(tmpdir(), "nudge-todo-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

const loop: GraphManifestSpec = {
  id: "nudge-todo-loop",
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

const open = [{ content: "Fix part 8", status: "in_progress" }];
const closed = [{ content: "Fix part 8", status: "done" }];

test("a stop with open todos is sent back once and can then finish", async () => {
  const { root, stateDir } = scratch();
  const db = openLog(":memory:");
  const bodies: string[] = [];
  const provider = createStubProvider((req, turn) => {
    bodies.push(JSON.stringify(req.body));
    if (turn === 0) return stubTurn({ calls: [{ id: "t1", name: "todo", args: { items: open } }] });
    if (turn === 2) return stubTurn({ calls: [{ id: "t2", name: "todo", args: { items: closed } }] });
    return stubTurn({ text: "now fixing part 8" });
  });
  const out = await runGraph(db, "nudge-finish", loop, { mode: "build", projectRoot: root, stateDir, provider, profile, registry });
  const events = readRun(db, "nudge-finish");
  db.close();
  expect(out.status).toBe("succeeded");
  expect(events.filter((e) => e.kind === "turn.open_todos_nudge")).toHaveLength(1);
  expect(bodies[2]).toContain("these todo items are still open");
  expect(bodies[2]).toContain("[in_progress] Fix part 8");
});

test("nudges stop after the cap and the run ends done_unverified", async () => {
  const { root, stateDir } = scratch();
  const db = openLog(":memory:");
  let turns = 0;
  const provider = createStubProvider((_req, turn) => {
    turns = turn + 1;
    return turn === 0 ? stubTurn({ calls: [{ id: "t1", name: "todo", args: { items: open } }] }) : stubTurn({ text: "done" });
  });
  const out = await runGraph(db, "nudge-cap", loop, { mode: "build", projectRoot: root, stateDir, provider, profile, registry });
  const events = readRun(db, "nudge-cap");
  db.close();
  expect(out.status).toBe("done_unverified");
  expect(events.filter((e) => e.kind === "turn.open_todos_nudge")).toHaveLength(2);
  expect(turns).toBe(4);
});

test("the nudge asks for the full answer again, since the last message is the answer", () => {
  const note = openTodoNote([{ content: "Fix part 8", status: "in_progress" }]);
  expect(note).toContain("end with your complete final answer again");
});
