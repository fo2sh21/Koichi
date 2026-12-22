import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { readLedger, type LedgerScope } from "../src/context/ledger/store.ts";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";

const makeManifest = (id: string): GraphManifestSpec => ({
  id,
  version: "1.0.0",
  tier: "direct",
  planEnvelope: { allowedTools: ["run_cmd"], maxEffectClass: "process_spawn", allowOutsideRoot: false },
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "process_spawn", prompt: "Do the task.", maxIterations: 2, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

async function midRunEdit(before: string, after: string) {
  const base = mkdtempSync(join(tmpdir(), "rt9-384-"));
  const prevCfg = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const db = openLog(":memory:");
  try {
    const codeGraph = effectiveCodeGraph({ ledger: true }, undefined);
    const opts = {
      mode: "build" as const,
      projectRoot: root,
      stateDir,
      registry: codeGraphRegistry(codeGraph),
      codeGraph,
      profile: { ...OPENCODE_GO, passBack: "none" as const, instructionFiles: "pair" as const },
      approvePlan: true as const,
    };
    writeFileSync(join(root, "AGENTS.md"), before, "utf8");
    const edits = createStubProvider((_req, turn) => {
      if (turn === 0) writeFileSync(join(root, "AGENTS.md"), after, "utf8");
      return stubTurn({ text: "done" });
    });
    await runGraph(db, "r1", makeManifest("rt9-384-1"), { ...opts, provider: edits });
    const done = createStubProvider(() => stubTurn({ text: "done" }));
    await runGraph(db, "r2", makeManifest("rt9-384-2"), { ...opts, provider: done, handover: { fromRunId: "r1" } });
    const texts = (scope: LedgerScope) => {
      const s = readLedger(db, scope);
      return { active: s.active.map((e) => e.text), proposed: s.proposed.map((e) => e.text) };
    };
    return { first: texts({ runId: "r1" }), next: texts({ runId: "r2" }) };
  } finally {
    if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prevCfg;
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
}

describe("#384: a rule deleted from AGENTS.md mid-run", () => {
  test("stays for that run and retires on the next user turn while the added rule waits for the user", async () => {
    const { first, next } = await midRunEdit("Never push to main.\nAlways run tests.\n", "Always run tests.\nNever delete logs.\n");
    expect(first).toEqual({ active: ["Never push to main.", "Always run tests."], proposed: ["Never delete logs."] });
    expect(next).toEqual({ active: ["Always run tests."], proposed: ["Never delete logs."] });
  });
});
