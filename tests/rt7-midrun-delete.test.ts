import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { readLedger } from "../src/context/ledger/store.ts";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";

const makeManifest = (id: string, prompt: string): GraphManifestSpec => ({
  id,
  version: "1.0.0",
  tier: "direct",
  planEnvelope: { allowedTools: ["run_cmd"], maxEffectClass: "process_spawn", allowOutsideRoot: false },
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "process_spawn", prompt, maxIterations: 2, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

describe("mid-run instruction-file deletion", () => {
  test("deleted rule is retired on the next user turn instead of staying active forever", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt7-b2-"));
    const prevCfg = process.env.KOICHI_USER_CONFIG;
    process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const db = openLog(":memory:");
    try {
      const codeGraph = effectiveCodeGraph({ ledger: true }, undefined);
      const registry = codeGraphRegistry(codeGraph);
      const profile = { ...OPENCODE_GO, passBack: "none" as const, instructionFiles: "pair" as const, governor: { effectiveWindow: 100_000 } };

      writeFileSync(join(root, "AGENTS.md"), "Never push to main.\nAlways run tests.\n", "utf8");
      const cmd = `bun -e "require('node:fs').writeFileSync('AGENTS.md', 'Always run tests.\\n')"`;
      const provider1 = createStubProvider((_req, turn) =>
        turn === 0 ? stubTurn({ calls: [{ id: "c1", name: "run_cmd", args: { command: cmd } }] }) : stubTurn({ text: "done" }),
      );
      await runGraph(db, "r1", makeManifest("b2-1", "do work"), {
        mode: "build",
        envelopeDefersToTable: true,
        projectRoot: root,
        stateDir,
        provider: provider1,
        registry,
        codeGraph,
        profile,
        approvePlan: true,
      });

      await runGraph(db, "r2", makeManifest("b2-2", "follow up"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: createStubProvider(() => stubTurn({ text: "done" })),
        registry,
        codeGraph,
        handover: { fromRunId: "r1" },
        profile,
        approvePlan: true,
      });
      const active = readLedger(db, { runId: "r2" }).active.map((e) => e.text);
      expect(active).toEqual(["Always run tests."]);
    } finally {
      if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
      else process.env.KOICHI_USER_CONFIG = prevCfg;
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
