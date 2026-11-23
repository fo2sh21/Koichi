import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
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
  const base = mkdtempSync(join(tmpdir(), "lma-req-exists-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

const registry = createRegistry([todoTool, requestToolTool]);
const profile = { ...OPENCODE_GO, passBack: "none" as const };

function loopWithEnvelope(allowedTools: string[]): GraphManifestSpec {
  return {
    id: "req-exists-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    planEnvelope: { allowedTools, maxEffectClass: "read", allowOutsideRoot: false },
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

describe("request_tool exists-but-not-allowed", () => {
  test("an exact tool name outside the envelope reports exists:true", () => {
    expect(
      requestToolTool.run(
        { capability: "todo", reason: "need todos", fallback: "skip" },
        { projectRoot: "/tmp", allowedTools: ["request_tool"], knownTools: ["request_tool", "todo"] },
      ),
    ).toEqual({
      available: false,
      exists: true,
      tool: "todo",
      capability: "todo",
      message: "todo exists but is not allowed in this run. Ask the user to allow it, or continue with the fallback.",
    });
  });

  test("a tool name appearing as a whole word in the text reports exists:true", () => {
    expect(
      requestToolTool.run(
        { capability: "use todo to track the work", reason: "need todos", fallback: "skip" },
        { projectRoot: "/tmp", allowedTools: ["request_tool"], knownTools: ["request_tool", "todo"] },
      ),
    ).toMatchObject({ available: false, exists: true, tool: "todo" });
  });

  test("a tool already in the envelope keeps the no-tool reply", () => {
    expect(
      requestToolTool.run(
        { capability: "todo", reason: "need todos", fallback: "skip" },
        { projectRoot: "/tmp", allowedTools: ["request_tool", "todo"], knownTools: ["request_tool", "todo"] },
      ),
    ).toEqual({
      available: false,
      capability: "todo",
      message: "No tool provides this capability in this run. Continue with the fallback, or ask the user.",
    });
  });

  test("an unknown capability keeps the no-tool reply", () => {
    expect(
      requestToolTool.run(
        { capability: "pdf signing", reason: "no signing tool exists", fallback: "ask the user" },
        { projectRoot: "/tmp", allowedTools: ["request_tool"], knownTools: ["request_tool", "todo"] },
      ),
    ).toEqual({
      available: false,
      capability: "pdf signing",
      message: "No tool provides this capability in this run. Continue with the fallback, or ask the user.",
    });
  });

  test("a build run surfaces exists:true for a tool outside the run envelope", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const args = { capability: "use todo to track the work", reason: "need todos", fallback: "skip" };
    const provider = createStubProvider((req, turn) =>
      turn === 0 ? stubTurn({ calls: [{ id: "r1", name: "request_tool", args }] }) : stubTurn({ text: "done" }),
    );
    try {
      const out = await runGraph(db, "req-exists", loopWithEnvelope(["request_tool"]), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        profile,
        registry,
      });
      expect(out.status).toBe("succeeded");
      const results = readRun(db, "req-exists")
        .filter((e) => e.kind === "tool.result")
        .map((e) => JSON.parse(e.payload) as { tool: string; output: unknown });
      expect(results).toHaveLength(1);
      expect(results[0]!.output).toMatchObject({ available: false, exists: true, tool: "todo" });
    } finally {
      db.close();
    }
  });
});
