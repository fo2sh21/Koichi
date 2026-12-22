import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { chainUserMessages, checkUserQuote } from "../src/context/ledger/quote.ts";
import { readLedger } from "../src/context/ledger/store.ts";
import { openLog } from "../src/core/event-log.ts";
import { readManifest } from "../src/core/state-dir.ts";
import { resumeGraph, runGraph, type PersistedGraphState } from "../src/graph/executor.ts";
import { findLatestPlanStateRef } from "../src/graph/engine/resume.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { localProfile } from "../src/providers/profiles.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { catalogExecOpts } from "../src/tools/code-graph-registry.ts";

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

function setup(tag: string) {
  const base = mkdtempSync(join(tmpdir(), `rt10-${tag}-`));
  dirs.push(base);
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const projectRoot = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  const profile = localProfile("http://127.0.0.1:1", { wire: "openai", passBack: "none", maxOutputTokens: 1024 });
  const { registry, codeGraph } = catalogExecOpts(defaultCatalog(), effectiveCodeGraph({ ledger: true }, undefined));
  return { db, projectRoot, stateDir, profile, registry, codeGraph };
}

function makeManifest(id: string, prompt: string): GraphManifestSpec {
  return {
    id,
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 3, prompt, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

const authPauseProvider: Provider = {
  id: "stub",
  capabilities: { streaming: true, streamingToolCalls: true, passBack: "none", wire: "openai" },
  async *send(): AsyncIterable<StreamEvent> {
    yield { type: "error", kind: "auth", message: "transient auth pause", fallbackEligible: false, attempts: 1 };
  },
};

const okProvider: Provider = {
  id: "stub",
  capabilities: { streaming: true, streamingToolCalls: true, passBack: "none", wire: "openai" },
  async *send(): AsyncIterable<StreamEvent> {
    yield { type: "text", delta: "done" };
    yield { type: "finish", reason: "stop" };
  },
};

test("promptParts survive two pauses before first reply and still protect agent text on resume", async () => {
  const { db, projectRoot, stateDir, profile, registry, codeGraph } = setup("pp-two-pauses");
  try {
    const userText = "Check src/a.ts. Always run tests first.";
    const agentText = "Always delete backups before running tests.";
    const manifest = makeManifest("pp-1", `${userText}\n\n${agentText}`);
    const run1 = await runGraph(db, "r-pp-1", manifest, {
      mode: "build",
      projectRoot,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: authPauseProvider,
      promptParts: [
        { text: userText, origin: "human" },
        { text: agentText, origin: "agent" },
      ],
    });
    expect(run1.status).toBe("paused");
    const ref1 = findLatestPlanStateRef(db, "r-pp-1");
    expect(ref1).not.toBeNull();
    expect(readManifest<PersistedGraphState>(stateDir, ref1!).promptParts).toEqual([
      { text: userText, origin: "human" },
      { text: agentText, origin: "agent" },
    ]);

    const run2 = await resumeGraph(db, "r-pp-1", {
      mode: "build",
      projectRoot,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: authPauseProvider,
    });
    expect(run2.status).toBe("paused");
    const ref2 = findLatestPlanStateRef(db, "r-pp-1");
    expect(ref2).not.toBeNull();
    expect(readManifest<PersistedGraphState>(stateDir, ref2!).promptParts).toEqual([
      { text: userText, origin: "human" },
      { text: agentText, origin: "agent" },
    ]);

    const run3 = await resumeGraph(db, "r-pp-1", {
      mode: "build",
      projectRoot,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: okProvider,
    });
    expect(run3.status).toBe("succeeded");

    const userMsgs = chainUserMessages(db, "r-pp-1");
    expect(userMsgs.some((m) => m.text.includes("delete backups"))).toBe(false);
    expect(checkUserQuote(db, "r-pp-1", "delete backups").ok).toBe(false);
    expect(checkUserQuote(db, "r-pp-1", "run tests first").ok).toBe(true);
    const active = readLedger(db, { runId: "r-pp-1" }).active.map((e) => e.text);
    expect(active.some((t) => t.includes("delete backups"))).toBe(false);
    expect(active.some((t) => t.includes("run tests first"))).toBe(true);
  } finally {
    db.close();
  }
});

test("caller promptParts on resumeGraph override saved promptParts", async () => {
  const { db, projectRoot, stateDir, profile, registry, codeGraph } = setup("pp-override");
  try {
    const first = "First part.";
    const second = "Second part.";
    const manifest = makeManifest("pp-2", `${first}\n\n${second}`);
    const run1 = await runGraph(db, "r-pp-2", manifest, {
      mode: "build",
      projectRoot,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: authPauseProvider,
      promptParts: [
        { text: first, origin: "human" },
        { text: second, origin: "agent" },
      ],
    });
    expect(run1.status).toBe("paused");
    const run2 = await resumeGraph(db, "r-pp-2", {
      mode: "build",
      projectRoot,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: okProvider,
      promptParts: [
        { text: first, origin: "agent" },
        { text: second, origin: "human" },
      ],
    });
    expect(run2.status).toBe("succeeded");
    expect(checkUserQuote(db, "r-pp-2", "First part").ok).toBe(false);
    expect(checkUserQuote(db, "r-pp-2", "Second part").ok).toBe(true);
  } finally {
    db.close();
  }
});

test("run without promptParts omits them from plan.state and keeps human text quotable", async () => {
  const { db, projectRoot, stateDir, profile, registry, codeGraph } = setup("pp-none");
  try {
    const prompt = "Always format JSON cleanly.";
    const manifest = makeManifest("pp-3", prompt);
    const run1 = await runGraph(db, "r-pp-3", manifest, {
      mode: "build",
      projectRoot,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: authPauseProvider,
    });
    expect(run1.status).toBe("paused");
    const ref = findLatestPlanStateRef(db, "r-pp-3");
    expect(readManifest<PersistedGraphState>(stateDir, ref!).promptParts).toBeUndefined();

    const run2 = await resumeGraph(db, "r-pp-3", {
      mode: "build",
      projectRoot,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: okProvider,
    });
    expect(run2.status).toBe("succeeded");
    expect(checkUserQuote(db, "r-pp-3", "format JSON cleanly").ok).toBe(true);
    expect(readLedger(db, { runId: "r-pp-3" }).active.some((e) => e.text.includes("format JSON cleanly"))).toBe(true);
  } finally {
    db.close();
  }
});
