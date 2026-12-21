import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { readLedger } from "../src/context/ledger/store.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";

const makeManifest = (id: string, prompt: string, tier: "direct" | "auto" = "direct"): GraphManifestSpec => ({
  id,
  version: "1.0.0",
  tier,
  planEnvelope: { allowedTools: ["run_cmd"], maxEffectClass: "process_spawn", allowOutsideRoot: false },
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "process_spawn", prompt, maxIterations: 2, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

describe("failed provider turn does not sync instruction files", () => {
  test("failed tier:auto turn logs no instruction-file rule events or hashes", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt7-b1-"));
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

      writeFileSync(join(root, "AGENTS.md"), "Never push to main.\n", "utf8");
      await runGraph(db, "t1", makeManifest("b1-1", "hi", "auto"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: createStubProvider(() => stubTurn({ text: "done" })),
        registry,
        codeGraph,
        profile,
        approvePlan: true,
      });
      expect(readLedger(db, { runId: "t1" }).active.map((e) => e.text)).toEqual(["Never push to main."]);

      writeFileSync(join(root, "AGENTS.md"), "Never run rm -rf.\n", "utf8");
      const outcome = await runGraph(db, "t2", makeManifest("b1-2", "retry me", "auto"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: createStubProvider(() => [{ type: "error", kind: "auth", message: "bad key", fallbackEligible: false, attempts: 1 }]),
        registry,
        codeGraph,
        handover: { fromRunId: "t1" },
        profile,
        approvePlan: true,
      });
      expect(outcome.status).toBe("failed");

      const t2Events = readRun(db, "t2").filter((e) => e.kind.startsWith("constraint.") || e.kind === "ledger.instruction_hashes");
      expect(t2Events.map((e) => e.kind)).toEqual([]);
    } finally {
      if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
      else process.env.KOICHI_USER_CONFIG = prevCfg;
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("retrying after a failed turn promotes the user's edit and retires the deleted rule", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt7-b1b-"));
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

      writeFileSync(join(root, "AGENTS.md"), "Never push to main.\n", "utf8");
      await runGraph(db, "t1", makeManifest("b1b-1", "hi", "auto"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: createStubProvider(() => stubTurn({ text: "done" })),
        registry,
        codeGraph,
        profile,
        approvePlan: true,
      });

      writeFileSync(join(root, "AGENTS.md"), "Never run rm -rf.\n", "utf8");
      await runGraph(db, "t2", makeManifest("b1b-2", "retry me", "auto"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: createStubProvider(() => [{ type: "error", kind: "auth", message: "bad key", fallbackEligible: false, attempts: 1 }]),
        registry,
        codeGraph,
        handover: { fromRunId: "t1" },
        profile,
        approvePlan: true,
      });

      await runGraph(db, "t3", makeManifest("b1b-3", "retry me", "auto"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: createStubProvider(() => stubTurn({ text: "done" })),
        registry,
        codeGraph,
        handover: { fromRunId: "t2" },
        profile,
        approvePlan: true,
      });
      const after = readLedger(db, { runId: "t3" });
      expect({ active: after.active.map((e) => e.text), proposed: after.proposed.map((e) => e.text) }).toEqual({
        active: ["Never run rm -rf."],
        proposed: [],
      });
    } finally {
      if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
      else process.env.KOICHI_USER_CONFIG = prevCfg;
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
