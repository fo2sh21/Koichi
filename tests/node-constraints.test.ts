import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog } from "../src/core/event-log.ts";
import type { ConstraintSpec } from "../src/gateway/gateway.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { ConditionNode, type GraphManifestSpec } from "../src/graph/nodes.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setupDirs(): { root: string; stateDir: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-node-constraints-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  return { root, stateDir };
}

function captureConditionConstraints(
  fn: (seen: Map<string, readonly Readonly<ConstraintSpec>[]>) => Promise<void>,
): Promise<void> {
  const seen = new Map<string, readonly Readonly<ConstraintSpec>[]>();
  const orig = ConditionNode.prototype.execute;
  const spy = spyOn(ConditionNode.prototype, "execute").mockImplementation(function (this: ConditionNode, input, rt) {
    seen.set(this.id, rt.activeConstraints());
    return orig.call(this, input, rt);
  });
  return fn(seen).finally(() => {
    spy.mockRestore();
  });
}

describe("node runtime activeConstraints()", () => {
  test("a constraint pinned in the log but absent from the manifest appears in rt.activeConstraints()", async () => {
    const { root, stateDir } = setupDirs();
    const db = openLog(":memory:");
    const manifest: GraphManifestSpec = {
      id: "pinned-log-test",
      version: "1.0.0",
      tier: "plan",
      entryNodeId: "ask",
      constraints: [{ id: "from-manifest", maxFiles: 3 }],
      nodes: [
        { id: "ask", kind: "ask", question: "proceed?" },
        { id: "c1", kind: "condition", condition: { op: "eq", path: "x", value: 1 } },
        { id: "st", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "ask", to: "c1" },
        { from: "c1", to: "st" },
      ],
    };

    try {
      await captureConditionConstraints(async (seen) => {
        const paused = await runGraph(db, "pin-run", manifest, { mode: "build", projectRoot: root, stateDir });
        expect(paused.status).toBe("paused");
        expect(paused.pauseReason).toBe("awaiting-ask");

        appendEvent(
          db,
          "pin-run",
          "constraint.pinned",
          { constraint: { id: "from-log", noDestructive: true } },
          { actor: "kernel" },
        );

        const resumed = await resumeGraph(db, "pin-run", { mode: "build", projectRoot: root, stateDir, answer: "yes" });
        expect(resumed.status).toBe("succeeded");
        expect(seen.get("c1")).toEqual([
          { id: "from-manifest", maxFiles: 3 },
          { id: "from-log", noDestructive: true },
        ]);
      });
    } finally {
      db.close();
    }
  });

  test("a running sub-graph's constraint appears while it runs and not after", async () => {
    const { root, stateDir } = setupDirs();
    const db = openLog(":memory:");
    const manifest: GraphManifestSpec = {
      id: "subgraph-constraints-test",
      version: "1.0.0",
      tier: "plan",
      entryNodeId: "c-before",
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read" },
      constraints: [{ id: "parent-c", maxFiles: 2 }],
      nodes: [
        { id: "c-before", kind: "condition", condition: { op: "eq", path: "x", value: 1 } },
        {
          id: "r",
          kind: "reason",
          maxSurface: { maxNodes: 4, maxEdges: 4, maxDepth: 2, allowedTools: ["read_file"], maxEffectClass: "read" },
        },
        { id: "c-after", kind: "condition", condition: { op: "eq", path: "x", value: 1 } },
        { id: "st", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "c-before", to: "r" },
        { from: "r", to: "c-after" },
        { from: "c-after", to: "st" },
      ],
    };

    const provider = scripted([
      {
        stopReason: "completed",
        emitSubgraph: {
          id: "child-sub",
          version: "1.0.0",
          tier: "plan",
          entryNodeId: "sub-cond",
          constraints: [{ id: "sub-c", projectRootOnly: true }],
          nodes: [{ id: "sub-cond", kind: "condition", condition: { op: "eq", path: "x", value: 1 } }],
          edges: [],
        },
      },
    ]);

    try {
      await captureConditionConstraints(async (seen) => {
        const out = await runGraph(db, "sub-run", manifest, {
          mode: "build",
          projectRoot: root,
          stateDir,
          approvePlan: true,
          provider,
        });
        expect(out.status).toBe("succeeded");
        expect(seen.get("c-before")).toEqual([{ id: "parent-c", maxFiles: 2 }]);
        expect(seen.get("sub-cond")).toEqual([
          { id: "parent-c", maxFiles: 2 },
          { id: "sub-c", projectRootOnly: true },
        ]);
        expect(seen.get("c-after")).toEqual([{ id: "parent-c", maxFiles: 2 }]);
      });
    } finally {
      db.close();
    }
  });

  test("no duplicates when the same id is in both declared constraints and the pinned log", async () => {
    const { root, stateDir } = setupDirs();
    const db = openLog(":memory:");
    const manifest: GraphManifestSpec = {
      id: "dedup-constraints-test",
      version: "1.0.0",
      tier: "plan",
      entryNodeId: "ask",
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read" },
      constraints: [
        { id: "m1", maxFiles: 3 },
        { id: "shared", maxFiles: 2 },
      ],
      nodes: [
        { id: "ask", kind: "ask", question: "proceed?" },
        { id: "c-before", kind: "condition", condition: { op: "eq", path: "x", value: 1 } },
        {
          id: "r",
          kind: "reason",
          maxSurface: { maxNodes: 4, maxEdges: 4, maxDepth: 2, allowedTools: ["read_file"], maxEffectClass: "read" },
        },
        { id: "c-after", kind: "condition", condition: { op: "eq", path: "x", value: 1 } },
        { id: "st", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "ask", to: "c-before" },
        { from: "c-before", to: "r" },
        { from: "r", to: "c-after" },
        { from: "c-after", to: "st" },
      ],
    };

    const provider = scripted([
      {
        stopReason: "completed",
        emitSubgraph: {
          id: "child-dedup",
          version: "1.0.0",
          tier: "plan",
          entryNodeId: "sub-cond",
          constraints: [
            { id: "sub-pinned", projectRootOnly: true },
            { id: "sub-only", maxFiles: 1 },
          ],
          nodes: [{ id: "sub-cond", kind: "condition", condition: { op: "eq", path: "x", value: 1 } }],
          edges: [],
        },
      },
    ]);

    try {
      await captureConditionConstraints(async (seen) => {
        const paused = await runGraph(db, "dedup-run", manifest, {
          mode: "build",
          projectRoot: root,
          stateDir,
          provider,
        });
        expect(paused.status).toBe("paused");
        expect(paused.pauseReason).toBe("awaiting-ask");

        appendEvent(db, "dedup-run", "constraint.pinned", { constraint: { id: "shared", maxFiles: 2 } }, { actor: "kernel" });
        appendEvent(db, "dedup-run", "constraint.pinned", { constraint: { id: "extra", noDestructive: true } }, { actor: "kernel" });
        appendEvent(db, "dedup-run", "constraint.pinned", { constraint: { id: "sub-pinned", projectRootOnly: true } }, { actor: "kernel" });

        const resumed = await resumeGraph(db, "dedup-run", {
          mode: "build",
          projectRoot: root,
          stateDir,
          answer: "yes",
          provider,
        });
        expect(resumed.status).toBe("succeeded");

        expect(seen.get("c-before")).toEqual([
          { id: "m1", maxFiles: 3 },
          { id: "shared", maxFiles: 2 },
          { id: "extra", noDestructive: true },
          { id: "sub-pinned", projectRootOnly: true },
        ]);
        expect(seen.get("sub-cond")).toEqual([
          { id: "m1", maxFiles: 3 },
          { id: "shared", maxFiles: 2 },
          { id: "sub-pinned", projectRootOnly: true },
          { id: "sub-only", maxFiles: 1 },
          { id: "extra", noDestructive: true },
        ]);
        expect(seen.get("c-after")).toEqual([
          { id: "m1", maxFiles: 3 },
          { id: "shared", maxFiles: 2 },
          { id: "extra", noDestructive: true },
          { id: "sub-pinned", projectRootOnly: true },
        ]);
      });
    } finally {
      db.close();
    }
  });
});
