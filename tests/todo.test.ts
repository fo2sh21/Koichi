import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { readManifest } from "../src/core/state-dir.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { findLatestPlanStateRef } from "../src/graph/engine/resume.ts";
import type { PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";
import { askUserTool } from "../src/tools/ask_user.ts";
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
  const base = mkdtempSync(join(tmpdir(), "lma-todo-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function loop(): GraphManifestSpec {
  return {
    id: "todo-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

const profile = { ...OPENCODE_GO, passBack: "none" as const };
const registry = createRegistry([todoTool, askUserTool]);
const msgs = (r: CompiledRequest) => r.body.messages as { role: string; content: unknown }[];
const lastText = (r: CompiledRequest): string => {
  const m = msgs(r);
  const last = m[m.length - 1]!;
  return typeof last.content === "string" ? last.content : JSON.stringify(last.content);
};

describe("todo tool and tail", () => {
  test("the next request carries the rendered list after a todo call", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider((req, turn) =>
      turn === 0
        ? stubTurn({ calls: [{ id: "t1", name: "todo", args: { items: [{ content: "done item", status: "done" }, { content: "current item", status: "in_progress" }, { content: "pending item", status: "pending" }] } }] })
        : stubTurn({ text: "done" }),
    );
    const out = await runGraph(db, "todo-tail", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile, registry });
    expect(out.status).toBe("done_unverified");
    expect(provider.requests.length).toBe(4);
    const tail = lastText(provider.requests[1]!);
    expect(tail).toContain("Todo:");
    expect(tail).toContain("[x] done item");
    expect(tail).toContain("[>] current item");
    expect(tail).toContain("[ ] pending item");
    db.close();
  });

  test("the list survives pause/resume and replacing works", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider((req, turn) => {
      if (turn === 0) return stubTurn({ calls: [{ id: "t1", name: "todo", args: { items: [{ content: "first", status: "pending" }] } }] });
      if (turn === 1) return stubTurn({ calls: [{ id: "a1", name: "ask_user", args: { question: "go?" } }] });
      if (turn === 2) return stubTurn({ calls: [{ id: "t2", name: "todo", args: { items: [{ content: "second", status: "done" }] } }] });
      return stubTurn({ text: "done" });
    });
    const first = await runGraph(db, "todo-pause", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile, registry });
    expect(first.status).toBe("paused");
    const ref = findLatestPlanStateRef(db, "todo-pause");
    const saved = readManifest<PersistedGraphState>(stateDir, ref!);
    expect(saved.todo).toEqual([{ content: "first", status: "pending" }]);
    const resumed = await resumeGraph(db, "todo-pause", { mode: "build", projectRoot: root, stateDir, provider, profile, registry, answer: "yes" });
    expect(resumed.status).toBe("succeeded");
    const bodies = provider.requests.map(lastText);
    expect(bodies.some((b) => b.includes("[ ] first"))).toBe(true);
    expect(bodies[bodies.length - 1]!.includes("[x] second")).toBe(true);
    expect(bodies[bodies.length - 1]!.includes("first")).toBe(false);
    db.close();
  });

  test("two in_progress items are a validation error and change nothing", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "t1", name: "todo", args: { items: [{ content: "a", status: "in_progress" }, { content: "b", status: "in_progress" }] } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "todo-bad", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile, registry });
    expect(out.status).toBe("succeeded");
    const denied = readRun(db, "todo-bad")
      .filter((e) => e.kind === "tool.denied")
      .map((e) => (JSON.parse(e.payload) as { reason: string }).reason);
    expect(denied).toEqual(["at most one in_progress item"]);
    expect(lastText(provider.requests[1]!).includes("Todo:")).toBe(false);
    db.close();
  });

  test("todo returns counts", () => {
    const out = todoTool.run({ items: [{ content: "a", status: "done" }, { content: "b", status: "pending" }] }, { projectRoot: "/tmp" });
    expect(out).toEqual({ ok: true, counts: { pending: 1, in_progress: 0, done: 1 } });
  });
});
