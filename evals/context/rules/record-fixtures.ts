import { defaultRegistry } from "../../../src/tools/registry.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../../../src/config/code-graph-config.ts";
import type { LedgerEvent } from "../../../src/context/ledger/ledger.ts";
import { openLog, startRun } from "../../../src/core/event-log.ts";
import { desugarManifest } from "../../../src/graph/desugar.ts";
import { proposeToolRules } from "../../../src/graph/engine/ledger-hooks.ts";
import { RunContext } from "../../../src/graph/engine/run-context.ts";
import type { ResolvedExecutorOptions, PersistedGraphState } from "../../../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../../../src/graph/nodes.ts";
import { OPENCODE_GO } from "../../../src/providers/profiles.ts";
import { SCENARIOS, type Scenario } from "./scenarios.ts";

const manifest: GraphManifestSpec = {
  id: "rules-fixture",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", prompt: "start task", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

export function recordInjectEvents(sc: Scenario): LedgerEvent[] {
  const base = mkdtempSync(join(tmpdir(), "rules-fixture-"));
  try {
    const root = join(base, "proj");
    mkdirSync(root, { recursive: true });
    const db = openLog(":memory:");
    startRun(db, sc.id);
    const desugared = desugarManifest(manifest, { projectRoot: root, registry: defaultRegistry() });
    const persisted: PersistedGraphState = {
      v: 2,
      runId: sc.id,
      manifest,
      registrySnapshot: desugared.registrySnapshot,
      planEnvelope: desugared.planEnvelope,
      cursor: { currentNodeId: "loop-1", frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
    };
    const profile = { ...OPENCODE_GO, passBack: "none" as const, instructionFiles: "off" as const, governor: { effectiveWindow: 100_000 } };
    const opts: ResolvedExecutorOptions = { registry: defaultRegistry(), mode: "build", projectRoot: root, stateDir: join(base, "state"), profile, codeGraph: effectiveCodeGraph({ ledger: true }, undefined) };
    const rc = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
    for (const [path, content] of Object.entries(sc.files)) proposeToolRules(rc, "read_file", { path }, { content }, join(root, path), undefined, false);
    return db.query("SELECT id, kind, actor, payload FROM events WHERE kind LIKE 'constraint.%' ORDER BY id").all() as LedgerEvent[];
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  for (const sc of SCENARIOS.filter((s) => s.channel === "inject")) {
    const events = recordInjectEvents(sc);
    writeFileSync(join(import.meta.dir, "fixtures", `${sc.id}.json`), JSON.stringify(events, null, 2) + "\n");
    console.log(sc.id, events.length);
  }
}
