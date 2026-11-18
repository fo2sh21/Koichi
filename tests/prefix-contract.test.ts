import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { compilePrefix, KERNEL_INSTRUCTIONS } from "../src/context/compiler.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-prefix-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  writeFileSync(join(root, "b.txt"), "beta");
  return { db: openLog(":memory:"), opts: { mode: "build" as const, projectRoot: root, stateDir } };
}

const loop = (prompt?: string): GraphManifestSpec => ({
  id: "provider-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true }, ...(prompt ? { prompt } : {}) },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

const read = (path: string) => stubTurn({ calls: [{ name: "read_file", args: { path } }], usage: { inputTokens: 3, outputTokens: 2 } });

const system = (p: ReturnType<typeof createStubProvider>, i = 0) => (p.requests[i]!.body.messages as { role: string; content: string }[])[0]!;

describe("pinned prefix sections", () => {
  test("the system message carries the kernel instructions, the task contract and the operator instructions, in that order", async () => {
    const { db, opts } = setup("order");
    const provider = createStubProvider([stubTurn({ text: "done" })]);
    const out = await runGraph(db, "pfx", loop(), { ...opts, provider, maxSteps: 30, operatorInstructions: "use tabs" });
    expect(out.status).toBe("succeeded");
    expect(system(provider).role).toBe("system");
    const content = system(provider).content;
    expect(content.startsWith(KERNEL_INSTRUCTIONS + "\n\n## Task contract\n")).toBe(true);
    expect(content.includes("Tier: direct")).toBe(true);
    expect(content.includes("Budget: 30 tool steps")).toBe(true);
    expect(content.endsWith("\n\n## Operator instructions\nuse tabs")).toBe(true);
  });

  test("without operator instructions there is no operator section", async () => {
    const { db, opts } = setup("no-op");
    const provider = createStubProvider([stubTurn({ text: "done" })]);
    const out = await runGraph(db, "pfx", loop(), { ...opts, provider });
    expect(out.status).toBe("succeeded");
    const content = system(provider).content;
    expect(content.includes("## Operator instructions")).toBe(false);
    expect(content.includes("Budget: none set")).toBe(true);
  });

  test("a resume reuses the pinned prefix even if the operator instructions changed", async () => {
    const { db, opts } = setup("resume");
    const first = createStubProvider([read("a.txt"), read("a.txt"), read("a.txt")]);
    const p = await runGraph(db, "pfx", loop(), { ...opts, maxSteps: 2, repeatedCallWarn: 99, repeatedCallPause: 99, provider: first, operatorInstructions: "v1" });
    expect(p.pauseReason).toBe("budget_threshold");
    const second = createStubProvider([stubTurn({ text: "done" })]);
    const r = await resumeGraph(db, "pfx", { ...opts, budgetGrant: { grantSteps: 5 }, provider: second, operatorInstructions: "v2" });
    expect(r.status).toBe("succeeded");
    expect(system(second).content).toBe(system(first).content);
    expect(system(second).content.includes("v1")).toBe(true);
    expect(system(second).content.includes("v2")).toBe(false);
  });

  test("compilePrefix without extras is unchanged", () => {
    expect(JSON.parse(compilePrefix(defaultRegistry())).system).toBe(KERNEL_INSTRUCTIONS);
  });
});
