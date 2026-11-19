import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { defaultStateDir, readManifest } from "../src/core/state-dir.ts";
import { resumeGraph, runGraph, type PersistedGraphState } from "../src/graph/executor.ts";
import { type GraphManifestSpec } from "../src/graph/nodes.ts";
import { runDirect, runReadTurns } from "./direct-helper.ts";
import { scripted } from "./scripted-provider.ts";

const temps: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    try {
      rmSync(temps.pop()!, { recursive: true, force: true });
    } catch {}
  }
});

function hasEntries(dir: string): boolean {
  return existsSync(dir) && readdirSync(dir).length > 0;
}

describe("pause and resume without explicit stateDir", () => {
  test("run without stateDir pausing on budget writes plan manifest under defaultStateDir() and resumes with grant", async () => {
    const root = tempDir("lma-proj-");
    writeFileSync(join(root, "a.txt"), "hello");
    const db = openLog(":memory:");

    const paused = await runReadTurns(
      db,
      "no-state-budget",
      { tool: "read_file", args: { path: "a.txt" } },
      { mode: "build", projectRoot: root, maxSteps: 0 },
    );
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("budget_threshold");

    const defDir = defaultStateDir();
    const planEv = readRun(db, "no-state-budget").findLast((e) => e.kind === "plan.state");
    expect(planEv).toBeDefined();
    const { planRef } = JSON.parse(planEv!.payload) as { planRef: string };
    expect(existsSync(join(defDir, "manifests", planRef))).toBe(true);
    expect(readManifest<PersistedGraphState>(defDir, planRef).runId).toBe("no-state-budget");

    const resumed = await resumeGraph(db, "no-state-budget", {
      mode: "build",
      projectRoot: root,
      budgetGrant: { grantSteps: 2 },
      provider: scripted(() => ({ finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 })),
    });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.terminal).toBe(true);
  });

  test("run with explicit stateDir writes there and nothing under defaultStateDir()", async () => {
    const root = tempDir("lma-proj-");
    const explicitState = join(tempDir("lma-explicit-"), "state");
    writeFileSync(join(root, "a.txt"), "hello");
    const db = openLog(":memory:");

    const paused = await runReadTurns(
      db,
      "explicit-state-budget",
      { tool: "read_file", args: { path: "a.txt" } },
      { mode: "build", projectRoot: root, maxSteps: 0, stateDir: explicitState },
    );
    expect(paused.status).toBe("paused");

    const defDir = defaultStateDir();
    expect(hasEntries(defDir)).toBe(false);

    const planEv = readRun(db, "explicit-state-budget").findLast((e) => e.kind === "plan.state");
    expect(planEv).toBeDefined();
    const { planRef } = JSON.parse(planEv!.payload) as { planRef: string };
    expect(existsSync(join(explicitState, "manifests", planRef))).toBe(true);

    const resumed = await resumeGraph(db, "explicit-state-budget", {
      mode: "build",
      projectRoot: root,
      stateDir: explicitState,
      budgetGrant: { grantSteps: 2 },
      provider: scripted(() => ({ finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 })),
    });
    expect(resumed.status).toBe("succeeded");
    expect(hasEntries(defDir)).toBe(false);
  });

  test("run without stateDir that completes without pausing creates nothing under defaultStateDir()", async () => {
    const root = tempDir("lma-proj-");
    writeFileSync(join(root, "a.txt"), "hello");
    const db = openLog(":memory:");

    const outcome = await runDirect(
      db,
      "no-state-direct",
      { tool: "read_file", args: { path: "a.txt" } },
      { mode: "build", projectRoot: root },
    );
    expect(outcome.status).toBe("succeeded");
    expect(hasEntries(defaultStateDir())).toBe(false);
  });

  test("run without stateDir pausing at plan gate writes manifest under defaultStateDir() and resumes", async () => {
    const root = tempDir("lma-proj-");
    writeFileSync(join(root, "a.txt"), "hello");
    const db = openLog(":memory:");
    const manifest: GraphManifestSpec = {
      id: "plan-gate-no-state",
      version: "1.0.0",
      tier: "plan",
      entryNodeId: "act-1",
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      nodes: [
        { id: "act-1", kind: "act", tool: "read_file", args: { path: "a.txt" }, reversibility: "irreversible" },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "act-1", to: "stop-1" }],
    };

    const paused = await runGraph(db, "gate-no-state", manifest, {
      mode: "build",
      projectRoot: root,
    });
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("awaiting-plan-approval");

    const planEv = readRun(db, "gate-no-state").findLast((e) => e.kind === "plan.state");
    expect(planEv).toBeDefined();
    const { planRef } = JSON.parse(planEv!.payload) as { planRef: string };
    expect(existsSync(join(defaultStateDir(), "manifests", planRef))).toBe(true);

    const resumed = await resumeGraph(db, "gate-no-state", {
      mode: "build",
      projectRoot: root,
      approvePlan: true,
    });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.terminal).toBe(true);
  });

  test("run without stateDir pausing on deferred write stages payload under defaultStateDir() and resumes", async () => {
    const root = tempDir("lma-proj-");
    const ext = join(tempDir("lma-ext-"), "out");
    mkdirSync(ext, { recursive: true });
    const targetFile = join(ext, "big.txt");
    const bigContent = "B".repeat(70_000);
    const db = openLog(":memory:");
    const manifest: GraphManifestSpec = {
      id: "deferred-no-state",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "act-w",
      planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "file_write", allowOutsideRoot: true },
      nodes: [
        { id: "act-w", kind: "act", tool: "write_file", args: { path: targetFile, content: bigContent } },
        { id: "ver-w", kind: "verify", verifier: { verifierKind: "file_hash", targetNodeId: "act-w" } },
        { id: "stop-w", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "act-w", to: "ver-w" },
        { from: "ver-w", to: "stop-w", when: "pass" },
      ],
    };

    const paused = await runGraph(db, "deferred-no-state", manifest, {
      mode: "build",
      projectRoot: root,
      outsideRootPolicy: { allowedRoots: [ext] },
      approvePlan: true,
    });
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("awaiting-ask");
    expect(existsSync(targetFile)).toBe(false);
    expect(hasEntries(join(defaultStateDir(), "staging"))).toBe(true);

    const resumed = await resumeGraph(db, "deferred-no-state", {
      mode: "build",
      projectRoot: root,
      outsideRootPolicy: { allowedRoots: [ext] },
      humanApprovalId: "approve-big-write",
    });
    expect(resumed.status).toBe("succeeded");
    expect(readFileSync(targetFile, "utf8")).toBe(bigContent);
  });
});
