import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun } from "../src/core/event-log.ts";
import { readManifest, writeManifest } from "../src/core/state-dir.ts";
import { resumeGraph, runGraph, type PersistedGraphState } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const DONE_COND = { op: "eq" as const, path: "done", value: true };

function withScratch(fn: (ctx: { root: string; stateDir: string; db: ReturnType<typeof openLog> }) => Promise<void>): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), "lma-done-scope-"));
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  return fn({ root, stateDir, db }).finally(() => {
    db.close();
    rmSync(base, { recursive: true, force: true });
  });
}

function latestPlanState(db: ReturnType<typeof openLog>, runId: string, stateDir: string): PersistedGraphState {
  const ev = readRun(db, runId).filter((e) => e.kind === "plan.state").at(-1)!;
  return readManifest<PersistedGraphState>(stateDir, (JSON.parse(ev.payload) as { planRef: string }).planRef);
}

function enteredCount(db: ReturnType<typeof openLog>, runId: string, nodeId: string): number {
  return readRun(db, runId)
    .filter((e) => e.kind === "node.entered")
    .map((e) => JSON.parse(e.payload) as { nodeId: string })
    .filter((p) => p.nodeId === nodeId).length;
}

describe("scoped done per loop frame", () => {
  test("1. inner inline loop completion does not end outer loop; act runs twice and provider runs in both iterations", () =>
    withScratch(async ({ root, stateDir, db }) => {
      const manifest: GraphManifestSpec = {
        id: "outer-inner-act",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "outer",
        planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "file_write" },
        nodes: [
          {
            id: "outer",
            kind: "loop",
            declaredEffectClass: "file_write",
            maxIterations: 2,
            bodyEntryNodeId: "inner",
            bodyNodes: [
              { id: "inner", kind: "loop", declaredEffectClass: "read", maxIterations: 2, terminationCondition: DONE_COND },
              { id: "write-after", kind: "act", tool: "write_file", args: { path: "out.txt", content: "ok" } },
            ],
            bodyEdges: [{ from: "inner", to: "write-after" }],
          },
          { id: "v-out", kind: "verify", verifier: { verifierKind: "file_hash", path: "out.txt" } },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "outer", to: "v-out" },
          { from: "v-out", to: "stop", when: "pass" },
        ],
      };

      const provider = createStubProvider(() => stubTurn({ text: "done" }));
      const out = await runGraph(db, "scoped-1", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
      });

      expect(out.status).toBe("succeeded");
      expect(provider.requests.length).toBe(2);
      expect(enteredCount(db, "scoped-1", "write-after")).toBe(2);
      expect(readFileSync(join(root, "out.txt"), "utf8")).toBe("ok");
    }));

  test("2. sequential loops with terminationCondition on done both run", () =>
    withScratch(async ({ root, stateDir, db }) => {
      const manifest: GraphManifestSpec = {
        id: "seq-loops",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "loop-a",
        nodes: [
          { id: "loop-a", kind: "loop", declaredEffectClass: "read", maxIterations: 2, terminationCondition: DONE_COND },
          { id: "loop-b", kind: "loop", declaredEffectClass: "read", maxIterations: 2, terminationCondition: DONE_COND },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "loop-a", to: "loop-b" },
          { from: "loop-b", to: "stop" },
        ],
      };

      const provider = createStubProvider(() => stubTurn({ text: "done" }));
      const out = await runGraph(db, "scoped-2", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
      });

      expect(out.status).toBe("succeeded");
      expect(provider.requests.length).toBe(2);
      expect(enteredCount(db, "scoped-2", "loop-a")).toBe(1);
      expect(enteredCount(db, "scoped-2", "loop-b")).toBe(1);
    }));

  test("3. reason node outside any loop completes, then loop with terminationCondition on done still runs", () =>
    withScratch(async ({ root, stateDir, db }) => {
      const manifest: GraphManifestSpec = {
        id: "reason-then-loop",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "r-top",
        nodes: [
          { id: "r-top", kind: "reason", declaredEffectClass: "read" },
          { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 2, terminationCondition: DONE_COND },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "r-top", to: "loop-1" },
          { from: "loop-1", to: "stop" },
        ],
      };

      const provider = createStubProvider(() => stubTurn({ text: "done" }));
      const out = await runGraph(db, "scoped-3", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
      });

      expect(out.status).toBe("succeeded");
      expect(provider.requests.length).toBe(2);
      expect(enteredCount(db, "scoped-3", "r-top")).toBe(1);
      expect(enteredCount(db, "scoped-3", "loop-1")).toBe(1);
    }));

  test("4. body [b-reason, inner] keeps outer completed flag after inner completes", () =>
    withScratch(async ({ root, stateDir, db }) => {
      const manifest: GraphManifestSpec = {
        id: "body-reason-then-inner",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "outer",
        nodes: [
          {
            id: "outer",
            kind: "loop",
            declaredEffectClass: "read",
            maxIterations: 3,
            terminationCondition: DONE_COND,
            bodyEntryNodeId: "b-reason",
            bodyNodes: [
              { id: "b-reason", kind: "reason", declaredEffectClass: "read" },
              { id: "inner", kind: "loop", declaredEffectClass: "read", maxIterations: 2, terminationCondition: DONE_COND },
            ],
            bodyEdges: [{ from: "b-reason", to: "inner" }],
          },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "outer", to: "stop" }],
      };

      const provider = createStubProvider(() => stubTurn({ text: "done" }));
      const out = await runGraph(db, "scoped-4", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
      });

      expect(out.status).toBe("succeeded");
      expect(provider.requests.length).toBe(2);
      expect(enteredCount(db, "scoped-4", "b-reason")).toBe(1);
      expect(enteredCount(db, "scoped-4", "inner")).toBe(1);
    }));

  test("5. body loop whose reason node completes still ends that loop", () =>
    withScratch(async ({ root, stateDir, db }) => {
      const manifest: GraphManifestSpec = {
        id: "body-reason-ends",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "outer",
        nodes: [
          {
            id: "outer",
            kind: "loop",
            declaredEffectClass: "read",
            maxIterations: 3,
            terminationCondition: DONE_COND,
            bodyEntryNodeId: "b-reason",
            bodyNodes: [{ id: "b-reason", kind: "reason", declaredEffectClass: "read" }],
            bodyEdges: [],
          },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "outer", to: "stop" }],
      };

      const provider = createStubProvider(() => stubTurn({ text: "done" }));
      const out = await runGraph(db, "scoped-5", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
      });

      expect(out.status).toBe("succeeded");
      expect(provider.requests.length).toBe(1);
      expect(enteredCount(db, "scoped-5", "b-reason")).toBe(1);
    }));

  test("6. legacy resume with done: true and no completed key ends inner loop and continues outer loop", () =>
    withScratch(async ({ root, stateDir, db }) => {
      writeFileSync(join(root, "a.txt"), "alpha");
      const manifest: GraphManifestSpec = {
        id: "legacy-resume-nested",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "outer",
        planEnvelope: { allowedTools: ["read_file", "write_file"], maxEffectClass: "file_write" },
        nodes: [
          {
            id: "outer",
            kind: "loop",
            declaredEffectClass: "file_write",
            maxIterations: 2,
            bodyEntryNodeId: "inner",
            bodyNodes: [
              { id: "inner", kind: "loop", declaredEffectClass: "read", maxIterations: 3, terminationCondition: DONE_COND },
              { id: "after-inner", kind: "act", tool: "write_file", args: { path: "after.txt", content: "ok" } },
            ],
            bodyEdges: [{ from: "inner", to: "after-inner" }],
          },
          { id: "v-after", kind: "verify", verifier: { verifierKind: "file_hash", path: "after.txt" } },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "outer", to: "v-after" },
          { from: "v-after", to: "stop", when: "pass" },
        ],
      };

      const paused = await runGraph(db, "scoped-6", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        maxSteps: 1,
        provider: createStubProvider([stubTurn({ calls: [{ name: "read_file", args: { path: "a.txt" } }] })]),
      });
      expect(paused.status).toBe("paused");
      expect(paused.pauseReason).toBe("budget_threshold");

      const blob = latestPlanState(db, "scoped-6", stateDir);
      expect(blob.cursor.frames.length).toBe(2);
      const legacyBlob: PersistedGraphState = {
        ...blob,
        cursor: {
          ...blob.cursor,
          frames: blob.cursor.frames.map(({ completed: _c, ...f }) => f),
          stateEntries: [...blob.cursor.stateEntries.filter(([k]) => k !== "done"), ["done", true]],
        },
      };
      appendEvent(db, "scoped-6", "plan.state", { planRef: writeManifest(stateDir, legacyBlob) }, { actor: "kernel" });

      const resumeProvider = createStubProvider(() => stubTurn({ text: "done" }));
      const resumed = await resumeGraph(db, "scoped-6", {
        mode: "build",
        projectRoot: root,
        stateDir,
        budgetGrant: { grantSteps: 5 },
        provider: resumeProvider,
      });

      expect(resumed.status).toBe("succeeded");
      // Outer iter 0 resumed into inner (exited immediately via legacy rule), then outer iter 1 called inner once.
      expect(resumeProvider.requests.length).toBe(1);
      expect(enteredCount(db, "scoped-6", "after-inner")).toBe(2);
    }));

  test("7. paused frame with nothing scoped omits the completed key", () =>
    withScratch(async ({ root, stateDir, db }) => {
      writeFileSync(join(root, "a.txt"), "alpha");
      const manifest: GraphManifestSpec = {
        id: "pause-unscoped",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "loop-1",
        nodes: [
          { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 3, terminationCondition: DONE_COND },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "loop-1", to: "stop" }],
      };

      const paused = await runGraph(db, "scoped-7", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        maxSteps: 1,
        provider: createStubProvider([stubTurn({ calls: [{ name: "read_file", args: { path: "a.txt" } }] })]),
      });
      expect(paused.status).toBe("paused");

      const blob = latestPlanState(db, "scoped-7", stateDir);
      expect(blob.cursor.frames.length).toBe(1);
      expect("completed" in blob.cursor.frames[0]!).toBe(false);
    }));

  test("exhausted outer loop with terminationCondition on done fails even when inner loop completed", () =>
    withScratch(async ({ root, stateDir, db }) => {
      const manifest: GraphManifestSpec = {
        id: "exhausted-outer",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "outer",
        nodes: [
          {
            id: "outer",
            kind: "loop",
            declaredEffectClass: "read",
            maxIterations: 2,
            terminationCondition: DONE_COND,
            bodyEntryNodeId: "inner",
            bodyNodes: [{ id: "inner", kind: "loop", declaredEffectClass: "read", maxIterations: 1, terminationCondition: DONE_COND }],
            bodyEdges: [],
          },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "outer", to: "stop" }],
      };

      const out = await runGraph(db, "scoped-exhaust", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: createStubProvider(() => stubTurn({ text: "done" })),
      });

      expect(out.status).toBe("failed");
      expect(out.reason).toBe("cap_exceeded");
      expect(out.subReason).toBe("max_iterations_exceeded");
    }));

  test("new-format pause after prior done marks completed: false so resume continues the loop", () =>
    withScratch(async ({ root, stateDir, db }) => {
      writeFileSync(join(root, "a.txt"), "alpha");
      const manifest: GraphManifestSpec = {
        id: "new-format-pause-after-done",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "outer",
        nodes: [
          {
            id: "outer",
            kind: "loop",
            declaredEffectClass: "read",
            maxIterations: 2,
            bodyEntryNodeId: "inner",
            bodyNodes: [
              { id: "inner", kind: "loop", declaredEffectClass: "read", maxIterations: 2, terminationCondition: DONE_COND },
              { id: "ask-after", kind: "ask", question: "continue?" },
            ],
            bodyEdges: [{ from: "inner", to: "ask-after" }],
          },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "outer", to: "stop" }],
      };

      const provider = createStubProvider(() => stubTurn({ text: "done" }));
      const p1 = await runGraph(db, "scoped-new-fmt", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
      });
      expect(p1.status).toBe("paused");
      expect(p1.pauseReason).toBe("awaiting-ask");

      const blob = latestPlanState(db, "scoped-new-fmt", stateDir);
      expect(blob.cursor.frames.length).toBe(1);
      expect(blob.cursor.frames[0]!.completed).toBe(false);

      const p2 = await resumeGraph(db, "scoped-new-fmt", {
        mode: "build",
        projectRoot: root,
        stateDir,
        answer: "yes",
        provider,
      });
      expect(p2.status).toBe("paused");
      expect(p2.pauseReason).toBe("awaiting-ask");

      const done = await resumeGraph(db, "scoped-new-fmt", {
        mode: "build",
        projectRoot: root,
        stateDir,
        answer: "yes",
        provider,
      });
      expect(done.status).toBe("succeeded");
      expect(provider.requests.length).toBe(2);
    }));
  test("an inline loop that completes while a call is pending does not mark its parent on resume", () =>
    withScratch(async ({ root, stateDir, db }) => {
      const manifest: GraphManifestSpec = {
        id: "inline-pending-completed",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "outer",
        nodes: [
          {
            id: "outer",
            kind: "loop",
            declaredEffectClass: "read",
            maxIterations: 2,
            terminationCondition: DONE_COND,
            bodyEntryNodeId: "inner",
            bodyNodes: [{ id: "inner", kind: "loop", declaredEffectClass: "read", maxIterations: 2, terminationCondition: DONE_COND }],
          },
          { id: "stop", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "outer", to: "stop" }],
      };
      const ask = { name: "ask_user", args: { question: "Which?" } };
      const provider = createStubProvider((_req, turn) =>
        turn === 0 ? stubTurn({ calls: [ask], control: { stopReason: "completed" } }) : stubTurn({ text: "done" }),
      );
      const p1 = await runGraph(db, "inline-pending", manifest, { mode: "build", projectRoot: root, stateDir, provider });
      expect(p1.pauseReason).toBe("awaiting-ask");
      const out = await resumeGraph(db, "inline-pending", { mode: "build", projectRoot: root, stateDir, answer: "A", provider });
      expect(out.status).toBe("failed");
      expect(provider.requests.length).toBe(2);
    }));
});
