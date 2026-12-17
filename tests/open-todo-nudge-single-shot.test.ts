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
  const base = mkdtempSync(join(tmpdir(), "nudge-single-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function plain(kind: "reason" | "repair"): GraphManifestSpec {
  return {
    id: `nudge-${kind}`,
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "r-1",
    nodes: [
      { id: "r-1", kind: "reason", declaredEffectClass: "read" },
      { id: "r-2", kind, declaredEffectClass: kind === "repair" ? "file_write" : "read" },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [
      { from: "r-1", to: "r-2" },
      { from: "r-2", to: "stop-1" },
    ],
  };
}

const profile = { ...OPENCODE_GO, passBack: "none" as const };
const registry = createRegistry([todoTool]);
const open = [{ content: "Fix part 8", status: "in_progress" }];
const closed = [{ content: "Fix part 8", status: "done" }];

for (const kind of ["reason", "repair"] as const) {
  test(`a ${kind} node that stops with open todos is nudged and runs again`, async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const bodies: string[] = [];
    const provider = createStubProvider((req, turn) => {
      bodies.push(JSON.stringify(req.body));
      if (turn === 0) return stubTurn({ calls: [{ id: "t1", name: "todo", args: { items: open } }] });
      if (turn === 1) return stubTurn({ text: "stopping early" });
      if (turn === 2) return stubTurn({ calls: [{ id: "t2", name: "todo", args: { items: closed } }] });
      return stubTurn({ text: "all done" });
    });
    const out = await runGraph(db, `single-${kind}`, plain(kind), { mode: "build", projectRoot: root, stateDir, provider, profile, registry });
    const events = readRun(db, `single-${kind}`);
    db.close();
    expect(events.filter((e) => e.kind === "turn.open_todos_nudge")).toHaveLength(1);
    expect(bodies[2]).toContain("these todo items are still open");
    expect(events.filter((e) => e.kind === "node.entered" && (JSON.parse(e.payload) as { nodeId: string }).nodeId === "r-2")).toHaveLength(2);
    expect(out.status).toBe("succeeded");
  });
}

test("a single-shot node stops re-running once the nudge cap is reached", async () => {
  const { root, stateDir } = scratch();
  const db = openLog(":memory:");
  let turns = 0;
  const provider = createStubProvider((_req, turn) => {
    turns = turn + 1;
    return turn === 0 ? stubTurn({ calls: [{ id: "t1", name: "todo", args: { items: open } }] }) : stubTurn({ text: "done" });
  });
  const out = await runGraph(db, "single-cap", plain("reason"), { mode: "build", projectRoot: root, stateDir, provider, profile, registry });
  const events = readRun(db, "single-cap");
  db.close();
  expect(events.filter((e) => e.kind === "turn.open_todos_nudge")).toHaveLength(2);
  expect(turns).toBe(4);
  expect(out.status).not.toBe("succeeded");
});
