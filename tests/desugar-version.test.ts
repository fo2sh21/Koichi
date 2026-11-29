import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun } from "../src/core/event-log.ts";
import { readManifest, writeManifest } from "../src/core/state-dir.ts";
import { resumeGraph, runGraph, type PersistedGraphState } from "../src/graph/executor.ts";
import { DESUGAR_VERSION } from "../src/graph/desugar-version.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-desugar-version-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "f.txt"), "file-bytes");
  return { root, stateDir };
}

function loop(): GraphManifestSpec {
  return {
    id: "desugar-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

const profile = { ...OPENCODE_GO, passBack: "none" as const };
const askCall = { name: "ask_user", args: { question: "Which option?", options: ["A", "B"], why: "need a decision" } };

function pausingProvider() {
  return createStubProvider((_, turn) =>
    turn === 0 ? stubTurn({ text: "asking", calls: [askCall] }) : stubTurn({ text: "done" }),
  );
}

function latestPlanRef(db: ReturnType<typeof openLog>, runId: string): string {
  const refs = readRun(db, runId)
    .filter((e) => e.kind === "plan.state")
    .map((e) => (JSON.parse(e.payload) as { planRef?: string }).planRef)
    .filter((r): r is string => typeof r === "string");
  return refs.at(-1)!;
}

const payload = (e: { payload: string }) => JSON.parse(e.payload) as Record<string, unknown>;

describe("desugar version pin", () => {
  test("paused state carries the current desugar version", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "dv-pinned", loop(), { mode: "build", projectRoot: root, stateDir, provider: pausingProvider(), profile });
      expect(out.status).toBe("paused");
      const blob = readManifest<PersistedGraphState>(stateDir, latestPlanRef(db, "dv-pinned"));
      expect(DESUGAR_VERSION).toBe(1);
      expect(blob.desugarVersion).toBe(1);
    } finally {
      db.close();
    }
  });

  test("resume with a newer pinned desugar version fails as desugar_changed without running tools", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const provider = pausingProvider();
      const first = await runGraph(db, "dv-changed", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile });
      expect(first.status).toBe("paused");
      const callsBefore = provider.requests.length;
      const blob = readManifest<PersistedGraphState>(stateDir, latestPlanRef(db, "dv-changed"));
      const ref = writeManifest(stateDir, { ...blob, desugarVersion: 99 });
      appendEvent(db, "dv-changed", "plan.state", { planRef: ref }, { actor: "kernel" });
      const resumed = await resumeGraph(db, "dv-changed", { mode: "build", projectRoot: root, stateDir, provider, profile, answer: "use option B" });
      expect(resumed.status).toBe("failed");
      expect((resumed as { reason?: string }).reason).toBe("desugar_changed");
      expect(provider.requests.length).toBe(callsBefore);
      const failed = readRun(db, "dv-changed").filter((e) => e.kind === "run.failed").at(-1)!;
      expect(payload(failed)).toMatchObject({
        reason: "desugar_changed",
        detail: "run was expanded by desugar v99, this code is v1; restart the task",
      });
    } finally {
      db.close();
    }
  });

  test("a blob with no desugar version resumes normally", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const provider = pausingProvider();
      const first = await runGraph(db, "dv-legacy", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile });
      expect(first.status).toBe("paused");
      const blob = readManifest<PersistedGraphState>(stateDir, latestPlanRef(db, "dv-legacy"));
      const { desugarVersion: _dropped, ...legacy } = blob as PersistedGraphState & { desugarVersion?: number };
      const ref = writeManifest(stateDir, legacy);
      appendEvent(db, "dv-legacy", "plan.state", { planRef: ref }, { actor: "kernel" });
      const resumed = await resumeGraph(db, "dv-legacy", { mode: "build", projectRoot: root, stateDir, provider, profile, answer: "use option B" });
      expect(resumed.status).toBe("succeeded");
    } finally {
      db.close();
    }
  });
});
