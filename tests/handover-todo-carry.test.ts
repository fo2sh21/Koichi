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
  const base = mkdtempSync(join(tmpdir(), "handover-todo-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

const loop: GraphManifestSpec = {
  id: "handover-todo-loop",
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

test("(a) carries open todos across handover and nudges on text-only stop", async () => {
  const { root, stateDir } = scratch();
  const db = openLog(":memory:");
  try {
    const h1Items = [
      { content: "Part 11", status: "done" },
      { content: "Part 12", status: "in_progress" },
      { content: "Part 13", status: "pending" },
    ];
    const h1Provider = createStubProvider((_req, turn) =>
      turn === 0 ? stubTurn({ calls: [{ id: "t1", name: "todo", args: { items: h1Items } }] }) : stubTurn({ text: "stopping early" }),
    );
    await runGraph(db, "h1", loop, { mode: "build", projectRoot: root, stateDir, provider: h1Provider, profile, registry });

    const bodies: string[] = [];
    const allDone = [
      { content: "Part 11", status: "done" },
      { content: "Part 12", status: "done" },
      { content: "Part 13", status: "done" },
    ];
    const h2Provider = createStubProvider((req, turn) => {
      bodies.push(JSON.stringify(req.body));
      if (turn === 0) return stubTurn({ text: "Now collecting the last evidence for Parts 12-13" });
      if (turn === 1) return stubTurn({ calls: [{ id: "t2", name: "todo", args: { items: allDone } }] });
      return stubTurn({ text: "final" });
    });
    const out = await runGraph(db, "h2", loop, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: h2Provider,
      profile,
      registry,
      handover: { fromRunId: "h1" },
    });
    const events = readRun(db, "h2");
    expect(out.status).toBe("succeeded");
    expect(events.filter((e) => e.kind === "turn.open_todos_nudge")).toHaveLength(1);
    expect(bodies[1]).toContain("these todo items are still open");
    expect(bodies[1]).toContain("[in_progress] Part 12");
  } finally {
    db.close();
  }
});

test("(b) handover after all todos are done does not nudge", async () => {
  const { root, stateDir } = scratch();
  const db = openLog(":memory:");
  try {
    const doneItems = [{ content: "Part 1", status: "done" }];
    const p1 = createStubProvider((_req, turn) =>
      turn === 0 ? stubTurn({ calls: [{ id: "t1", name: "todo", args: { items: doneItems } }] }) : stubTurn({ text: "all done" }),
    );
    await runGraph(db, "done-1", loop, { mode: "build", projectRoot: root, stateDir, provider: p1, profile, registry });

    let turns = 0;
    const p2 = createStubProvider((_req, turn) => {
      turns = turn + 1;
      return stubTurn({ text: "summary" });
    });
    const out = await runGraph(db, "done-2", loop, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: p2,
      profile,
      registry,
      handover: { fromRunId: "done-1" },
    });
    const events = readRun(db, "done-2");
    expect(out.status).toBe("succeeded");
    expect(events.filter((e) => e.kind === "turn.open_todos_nudge")).toHaveLength(0);
    expect(turns).toBe(1);
  } finally {
    db.close();
  }
});

test("(c) fork cut untilSeq preserves open todo state before later completion", async () => {
  const { root, stateDir } = scratch();
  const db = openLog(":memory:");
  try {
    const open = [{ content: "Cut task", status: "in_progress" }];
    const closed = [{ content: "Cut task", status: "done" }];
    const p1 = createStubProvider((_req, turn) => {
      if (turn === 0) return stubTurn({ calls: [{ id: "t1", name: "todo", args: { items: open } }] });
      if (turn === 1) return stubTurn({ calls: [{ id: "t2", name: "todo", args: { items: closed } }] });
      return stubTurn({ text: "finished" });
    });
    await runGraph(db, "cut-1", loop, { mode: "build", projectRoot: root, stateDir, provider: p1, profile, registry });

    const proposals = readRun(db, "cut-1").filter((e) => e.kind === "tool.proposed");
    expect(proposals.length).toBeGreaterThanOrEqual(2);
    const untilSeq = proposals[1]!.seq;

    const p2 = createStubProvider((_req, turn) => {
      if (turn === 0) return stubTurn({ text: "trying to finish early" });
      if (turn === 1) return stubTurn({ calls: [{ id: "t3", name: "todo", args: { items: closed } }] });
      return stubTurn({ text: "done now" });
    });
    const out = await runGraph(db, "cut-2", loop, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: p2,
      profile,
      registry,
      handover: { fromRunId: "cut-1", untilSeq },
    });
    const events = readRun(db, "cut-2");
    expect(out.status).toBe("succeeded");
    expect(events.filter((e) => e.kind === "turn.open_todos_nudge")).toHaveLength(1);
  } finally {
    db.close();
  }
});

test("(d) chain carries open todo across a run with no todo calls", async () => {
  const { root, stateDir } = scratch();
  const db = openLog(":memory:");
  try {
    const open = [{ content: "Chain task", status: "pending" }];
    const p1 = createStubProvider((_req, turn) =>
      turn === 0 ? stubTurn({ calls: [{ id: "t1", name: "todo", args: { items: open } }] }) : stubTurn({ text: "stopping" }),
    );
    await runGraph(db, "chain-1", loop, { mode: "build", projectRoot: root, stateDir, provider: p1, profile, registry });

    const p2 = createStubProvider(() => stubTurn({ text: "no todo call here" }));
    const out2 = await runGraph(db, "chain-2", loop, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: p2,
      profile,
      registry,
      handover: { fromRunId: "chain-1" },
    });
    expect(out2.status).toBe("done_unverified");
    expect(readRun(db, "chain-2").filter((e) => e.kind === "turn.open_todos_nudge")).toHaveLength(2);

    const p3 = createStubProvider(() => stubTurn({ text: "still no todo call" }));
    await runGraph(db, "chain-3", loop, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: p3,
      profile,
      registry,
      handover: { fromRunId: "chain-2" },
    });
    const events3 = readRun(db, "chain-3");
    expect(events3.filter((e) => e.kind === "turn.open_todos_nudge").length).toBeGreaterThanOrEqual(1);
    const handoverEv = events3.find((e) => e.kind === "session.handover");
    expect(handoverEv).toBeDefined();
    const payload = JSON.parse(handoverEv!.payload) as { todo?: unknown };
    expect(Array.isArray(payload.todo)).toBe(true);
    expect(payload.todo).toEqual(open);
  } finally {
    db.close();
  }
});
