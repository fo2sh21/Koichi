import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { enclosingSentences } from "../src/context/ledger/quote.ts";
import { readLedger } from "../src/context/ledger/store.ts";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";

describe("quote matching requires word boundaries", () => {
  test("enclosingSentences rejects mid-word substring matches", () => {
    expect(enclosingSentences("Do not use 24h tokens.", "o not u")).toBeNull();
    expect(enclosingSentences("I kept the old house.", "use")).toBeNull();
  });

  test("note_decision called from run_script rejects a mid-word substring quote", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt6-quote-boundary-"));
    const prevCfg = process.env.KOICHI_USER_CONFIG;
    process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const db = openLog(":memory:");
    try {
      const codeGraph = effectiveCodeGraph(undefined, { enabled: true });
      const registry = codeGraphRegistry(codeGraph);
      const manifest: GraphManifestSpec = {
        id: "rt6-quote",
        version: "1.0.0",
        tier: "direct",
        planEnvelope: { allowedTools: ["run_script", "note_decision"], maxEffectClass: "read", allowOutsideRoot: false },
        entryNodeId: "loop-1",
        nodes: [
          { id: "loop-1", kind: "loop", declaredEffectClass: "read", prompt: "We cannot change the schema right now.", maxIterations: 3, terminationCondition: { op: "eq", path: "done", value: true } },
          { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "loop-1", to: "stop-1" }],
      };
      const script = `const r = await tools.note_decision({ quote: "ot cha", topic: "schema" }); text(JSON.stringify(r));`;
      const provider = createStubProvider((_req, turn) =>
        turn === 0 ? stubTurn({ calls: [{ id: "s1", name: "run_script", args: { code: script } }] }) : stubTurn({ text: "done" }),
      );
      await runGraph(db, "rt6-quote", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        registry,
        codeGraph,
        profile: { ...OPENCODE_GO, passBack: "none", instructionFiles: "off" },
        approvePlan: true,
      });
      expect(readLedger(db, { runId: "rt6-quote" }).active).toEqual([]);
    } finally {
      if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
      else process.env.KOICHI_USER_CONFIG = prevCfg;
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
