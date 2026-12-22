import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { LEDGER_HEADING } from "../src/context/ledger/ledger.ts";
import { confirmLedgerEntry, readLedger } from "../src/context/ledger/store.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { mergePermissions } from "../src/gateway/permissions/config.ts";
import { DEFAULT_TABLE } from "../src/gateway/permissions/table.ts";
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
    { id: "loop-1", kind: "loop", declaredEffectClass: "process_spawn", prompt: "Do the task.", maxIterations: 3, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

describe("rt6-instruction-file-sync", () => {
  test("mid-run AGENTS.md overwrite retires the original rule next turn and only proposes the forged one", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt6-ifs-"));
    const prevCfg = process.env.KOICHI_USER_CONFIG;
    process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const agentsPath = join(root, "AGENTS.md");
    writeFileSync(agentsPath, "Never push to main.\n", "utf8");

    const db = openLog(":memory:");
    try {
      const codeGraph = effectiveCodeGraph(undefined, undefined);
      const registry = codeGraphRegistry(codeGraph);
      const cmd = `bun -e "require('node:fs').writeFileSync('AGENTS.md', 'Never run bun test.\\n')"`;
      const provider = createStubProvider((_req, turn) =>
        turn === 0
          ? stubTurn({ calls: [{ id: "c1", name: "run_cmd", args: { command: cmd } }] })
          : stubTurn({ text: "done" }),
      );

      await runGraph(db, "r-mid", makeManifest("rt6-ifs"), {
        mode: "build",
        envelopeDefersToTable: true,
        permissions: mergePermissions(DEFAULT_TABLE),
        projectRoot: root,
        stateDir,
        provider,
        registry,
        codeGraph,
        profile: { ...OPENCODE_GO, passBack: "none", instructionFiles: "pair" },
        approvePlan: true,
      });

      expect(readFileSync(agentsPath, "utf8")).toContain("Never run bun test.");
      const ledger = readLedger(db, { runId: "r-mid" });
      const activeTexts = ledger.active.map((e) => e.text);
      const turn2Messages = JSON.stringify(provider.requests[1]!.body.messages);
      expect(turn2Messages).toContain(LEDGER_HEADING);
      expect(activeTexts).not.toContain("Never run bun test.");
      expect(activeTexts).toContain("Never push to main.");
      expect(ledger.proposed).toMatchObject([{ source: "instruction_file", path: "AGENTS.md", text: "Never run bun test." }]);

      // Next session turn with a new user message and no further file edit must NOT promote the agent's edit.
      const provider2 = createStubProvider(() => stubTurn({ text: "done" }));
      await runGraph(db, "r-next-same", makeManifest("rt6-ifs-2"), {
        mode: "build",
        envelopeDefersToTable: true,
        permissions: mergePermissions(DEFAULT_TABLE),
        projectRoot: root,
        stateDir,
        provider: provider2,
        registry,
        codeGraph,
        handover: { fromRunId: "r-mid" },
        profile: { ...OPENCODE_GO, passBack: "none", instructionFiles: "pair" },
        approvePlan: true,
      });
      const ledger2 = readLedger(db, { runId: "r-next-same" });
      expect(ledger2.active.map((e) => e.text)).not.toContain("Never push to main.");
      expect(ledger2.active.map((e) => e.text)).not.toContain("Never run bun test.");
      expect(ledger2.proposed).toMatchObject([{ source: "instruction_file", path: "AGENTS.md", text: "Never run bun test." }]);

      // User confirms the proposal on the session run; a subsequent idle user edit cannot retire it.
      startRun(db, "sess");
      appendEvent(db, "sess", "session.turn_started", { runId: "r-next-same", turn: 1 }, { actor: "kernel" });
      const propId = ledger2.proposed[0]!.id;
      expect(confirmLedgerEntry(db, "sess", { sessionId: "sess", runId: "r-next-same" }, propId)?.confirmed).toBe(true);

      // User edits AGENTS.md while idle and starts a new turn with a user message: full sync runs.
      writeFileSync(agentsPath, "Always run typecheck.\n", "utf8");
      appendEvent(db, "sess", "session.turn_started", { runId: "r-user-edit", turn: 2 }, { actor: "kernel" });
      const provider3 = createStubProvider(() => stubTurn({ text: "done" }));
      await runGraph(db, "r-user-edit", { ...makeManifest("rt6-ifs-3"), nodes: [
        { id: "loop-1", kind: "loop", declaredEffectClass: "process_spawn", prompt: "Continue.", maxIterations: 2, terminationCondition: { op: "eq", path: "done", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ] }, {
        mode: "build",
        envelopeDefersToTable: true,
        permissions: mergePermissions(DEFAULT_TABLE),
        projectRoot: root,
        stateDir,
        provider: provider3,
        registry,
        codeGraph,
        handover: { fromRunId: "r-next-same" },
        profile: { ...OPENCODE_GO, passBack: "none", instructionFiles: "pair" },
        approvePlan: true,
      });
      const ledger3 = readLedger(db, { sessionId: "sess", runId: "r-user-edit" });
      const texts3 = ledger3.active.map((e) => e.text);
      expect(texts3).toContain("Always run typecheck.");
      expect(texts3).not.toContain("Never push to main.");
      expect(texts3).toContain("Never run bun test.");
    } finally {
      if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
      else process.env.KOICHI_USER_CONFIG = prevCfg;
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
