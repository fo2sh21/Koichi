import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { requestToolTool } from "../src/tools/request_tool.ts";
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
  const base = mkdtempSync(join(tmpdir(), "lma-req-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function loop(): GraphManifestSpec {
  return {
    id: "req-loop",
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

const registry = createRegistry([todoTool, requestToolTool]);
const profile = { ...OPENCODE_GO, passBack: "none" as const };
const args = { capability: "pdf signing", reason: "no signing tool exists", fallback: "ask the user" };

describe("request_tool", () => {
  test("plan mode allows both tools", () => {
    const { root } = scratch();
    expect(check("request_tool", args, { mode: "plan", projectRoot: root, registry })).toMatchObject({ verdict: "allow", reason: "read-tier" });
    expect(check("todo", { items: [] }, { mode: "plan", projectRoot: root, registry })).toMatchObject({ verdict: "allow", reason: "read-tier" });
  });

  test("build mode allows both tools", () => {
    const { root } = scratch();
    expect(check("request_tool", args, { mode: "build", projectRoot: root, registry })).toMatchObject({ verdict: "allow", reason: "read-tier" });
  });

  test("returns available:false with the exact message", () => {
    expect(requestToolTool.run(args, { projectRoot: "/tmp" })).toEqual({
      available: false,
      capability: "pdf signing",
      message: "No tool provides this capability in this run. Continue with the fallback, or ask the user.",
    });
  });

  test("a build run records the gap and continues", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider((req, turn) =>
      turn === 0 ? stubTurn({ calls: [{ id: "r1", name: "request_tool", args }] }) : stubTurn({ text: "done" }),
    );
    const out = await runGraph(db, "req-build", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile, registry });
    expect(out.status).toBe("succeeded");
    const results = readRun(db, "req-build")
      .filter((e) => e.kind === "tool.result")
      .map((e) => JSON.parse(e.payload) as { tool: string; output: unknown });
    expect(results.length).toBe(1);
    expect(results[0]!.tool).toBe("request_tool");
    expect(results[0]!.output).toEqual({
      available: false,
      capability: "pdf signing",
      message: "No tool provides this capability in this run. Continue with the fallback, or ask the user.",
    });
    db.close();
  });

  test("a plan run allows request_tool", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider((req, turn) =>
      turn === 0 ? stubTurn({ calls: [{ id: "r1", name: "request_tool", args }] }) : stubTurn({ text: "done" }),
    );
    const out = await runGraph(db, "req-plan", loop(), { mode: "plan", projectRoot: root, stateDir, provider, profile, registry });
    expect(out.status).toBe("succeeded");
    const denied = readRun(db, "req-plan").filter((e) => e.kind === "tool.denied");
    expect(denied).toEqual([]);
    db.close();
  });
});
