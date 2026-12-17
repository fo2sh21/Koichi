import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { readFileOutlineTool } from "../src/tools/read-file-outline.ts";
import { createRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const graph: GraphManifestSpec = {
  id: "seen-e2e",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "r-1",
  nodes: [
    { id: "r-1", kind: "loop", declaredEffectClass: "read", maxIterations: 6, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "r-1", to: "stop-1" }],
};

const cases = [
  { name: "full read", args: { path: "a.ts", full: true }, batch: false },
  { name: "range read", args: { path: "a.ts", start_line: 2, end_line: 4 }, batch: false },
  { name: "read in a parallel batch", args: { path: "a.ts", full: true }, batch: true },
];

for (const { name, args, batch } of cases) {
  test(`a repeat ${name} in the same window returns the unchanged stub`, async () => {
    const base = mkdtempSync(join(tmpdir(), "seen-e2e-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "b.ts"), "export const b = 1;\n");
    writeFileSync(join(root, "a.ts"), Array.from({ length: 10 }, (_, i) => `export const v${i} = ${i};`).join("\n"));
    const db = openLog(":memory:");
    const provider = createStubProvider((_req, turn) => {
      if (turn === 0) return stubTurn({ calls: [{ id: "c1", name: "read_file", args }] });
      if (turn === 1) return stubTurn({ calls: [{ id: "c2", name: "read_file", args }, ...(batch ? [{ id: "c3", name: "read_file", args: { path: "b.ts" } }] : [])] });
      return stubTurn({ text: "done" });
    });
    await runGraph(db, "seen-e2e", graph, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      profile: { ...OPENCODE_GO, passBack: "none" as const },
      registry: createRegistry([readFileOutlineTool]),
      codeGraph: effectiveCodeGraph(undefined, undefined),
    });
    const events = readRun(db, "seen-e2e");
    const results = events.filter((e) => e.kind === "tool.result").map((e) => (typeof e.payload === "string" ? JSON.parse(e.payload) : e.payload) as { output: { unchanged?: boolean } });
    db.close();
    expect(results).toHaveLength(batch ? 3 : 2);
    expect(results[0]!.output.unchanged).toBeUndefined();
    expect(results[1]!.output.unchanged).toBe(true);
  });
}
