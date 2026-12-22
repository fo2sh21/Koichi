import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { buildHandoverSeed } from "../src/core/handover.ts";
import { pinnedSession } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const dirs: string[] = [];
const prevCfg = process.env.KOICHI_USER_CONFIG;
afterAll(() => {
  if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = prevCfg;
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function makeRc(db: ReturnType<typeof openLog>, runId: string) {
  const base = mkdtempSync(join(tmpdir(), "rt10-sid-"));
  dirs.push(base);
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const projectRoot = join(base, "proj");
  mkdirSync(projectRoot, { recursive: true });
  const registry = defaultCatalog().base;
  const manifest: GraphManifestSpec = {
    id: runId,
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 2, prompt: "hi", terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
  const desugared = desugarManifest(manifest, { projectRoot, registry });
  return new RunContext(
    db,
    desugared,
    {
      v: 2,
      runId,
      manifest,
      registrySnapshot: desugared.registrySnapshot,
      planEnvelope: desugared.planEnvelope,
      cursor: {
        currentNodeId: desugared.entryNodeId,
        frames: [],
        stateEntries: [],
        observations: [],
        trackedPaths: [],
        consecutiveFailures: 0,
        callHistory: [],
        repairCounts: [],
        pendingProposal: null,
      },
    },
    { mode: "build", projectRoot, registry },
    {},
    new Set(),
    0,
  );
}

test("side requests with any purpose after governor.compacted keep the compaction sessionId", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "s-side", { tier: "direct", profile: "coding" });
    appendEvent(db, "s-side", "model.request", { sessionId: "old-sid" }, { actor: "kernel" });
    appendEvent(db, "s-side", "governor.compacted", { sessionId: "compacted-sid" }, { actor: "kernel" });
    appendEvent(db, "s-side", "model.request", { sessionId: "autopin-sid", purpose: "auto_pin" }, { actor: "kernel" });
    appendEvent(db, "s-side", "model.request", { sessionId: "other-sid", purpose: "classifier" }, { actor: "kernel" });

    const seed = buildHandoverSeed(db, "s-side");
    expect(seed.compactionSessionId).toBe("compacted-sid");
    expect(seed.providerSessionId).toBe("compacted-sid");

    const rc = makeRc(db, "s-side");
    expect(pinnedSession(rc)).toBe("compacted-sid");
  } finally {
    db.close();
  }
});

test("regular model.request without purpose still clears compactionSessionId and updates pinnedSession", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "s-reg", { tier: "direct", profile: "coding" });
    appendEvent(db, "s-reg", "governor.compacted", { sessionId: "compacted-sid" }, { actor: "kernel" });
    appendEvent(db, "s-reg", "model.request", { sessionId: "after-sid" }, { actor: "kernel" });
    appendEvent(db, "s-reg", "model.request", { sessionId: "side-sid", purpose: "auto_pin" }, { actor: "kernel" });

    const seed = buildHandoverSeed(db, "s-reg");
    expect(seed.compactionSessionId).toBeNull();
    expect(seed.providerSessionId).toBe("after-sid");

    const rc = makeRc(db, "s-reg");
    expect(pinnedSession(rc)).toBe("after-sid");
  } finally {
    db.close();
  }
});

test("side request still serves as fallback sessionId when no compaction or regular request exists", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "s-fb", { tier: "direct", profile: "coding" });
    appendEvent(db, "s-fb", "model.request", { sessionId: "pin-only-sid", purpose: "auto_pin" }, { actor: "kernel" });

    const seed = buildHandoverSeed(db, "s-fb");
    expect(seed.compactionSessionId).toBeNull();
    expect(seed.providerSessionId).toBe("pin-only-sid");

    const rc = makeRc(db, "s-fb");
    expect(pinnedSession(rc)).toBe("pin-only-sid");
  } finally {
    db.close();
  }
});
