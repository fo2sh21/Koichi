import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint, type CheckpointManifest } from "../src/core/checkpoints.ts";
import { appendEvent, getRollbackIntervals, isSeqRolledBack, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { containsSecretValue, readBlob, readManifest, sha256Hex, storeBlob, writeManifest } from "../src/core/state-dir.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { acquireWorkspaceLease, checkWritePathFence, releaseWorkspaceLease } from "../src/core/lease.ts";
import { captureRegistrySnapshot, verifyRegistrySnapshotParity } from "../src/graph/desugar.ts";
import { usedToolsOf } from "../src/graph/engine/interpreter.ts";
import type { PersistedGraphState } from "../src/graph/engine/types.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { scripted, type ScriptedTurn } from "./scripted-provider.ts";

const scratchDirs: string[] = [];
afterAll(() => {
  for (const d of scratchDirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): { base: string; root: string; stateDir: string } {
  const base = join(tmpdir(), `lma-rt3-${process.pid}-${name}-${Date.now()}`);
  scratchDirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

describe("#32 write-path fence fails closed on an unreadable overlapping lease manifest", () => {
  test("a later lease.taken whose manifest is missing stops the fence", () => {
    const { base, root, stateDir } = scratch("fence");
    const db = openLog(join(base, "harness.db"));
    try {
      startRun(db, "runA");
      startRun(db, "runB");
      const leaseA = acquireWorkspaceLease(db, "runA", [root], { stateDir });
      appendEvent(
        db,
        "runB",
        "lease.taken",
        { manifestRef: "f".repeat(64), rootHash: "0".repeat(64), supersededNonces: [] },
        { actor: "kernel" },
      );
      const res = checkWritePathFence(db, "runA", leaseA);
      expect(res.ok).toBe(false);
      releaseWorkspaceLease(db, "runA", leaseA);
    } finally {
      db.close();
    }
  });
});

describe("#29 registry parity covers tools queued behind the paused proposal", () => {
  test("a changed tool that is only queued in remainingProposals is detected", () => {
    const pinned = captureRegistrySnapshot(undefined, defaultRegistry());
    const mutated = createRegistry([readFileTool, { ...writeFileTool, version: "9.9.9" }]);
    const persisted = {
      manifest: { id: "m", version: "1.0.0", entryNodeId: "rs", nodes: [{ id: "rs", kind: "reason", declaredEffectClass: "read" }], edges: [] },
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read" },
      cursor: {
        currentNodeId: "rs",
        frames: [],
        pendingProposal: {
          proposalEventId: 1,
          nodeId: "rs",
          tool: "read_file",
          args: { path: "f.txt" },
          deferred: false,
          remainingProposals: [{ tool: "write_file", args: { path: "g.txt", content: "hi" } }],
        },
        pendingSubgraph: null,
        subgraphStack: [],
      },
    } as unknown as PersistedGraphState;
    const used = usedToolsOf(persisted, persisted.planEnvelope);
    expect(used.has("write_file")).toBe(true);
    const parity = verifyRegistrySnapshotParity(pinned, undefined, mutated, used);
    expect("changed" in parity && parity.changed).toEqual(["write_file"]);
  });
});

describe("#29 registry parity covers tools queued behind a paused or running sub-graph", () => {
  const base = (cursor: Record<string, unknown>) =>
    ({
      manifest: { id: "m", version: "1.0.0", entryNodeId: "rs", nodes: [{ id: "rs", kind: "reason", declaredEffectClass: "read" }], edges: [] },
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read" },
      cursor: { currentNodeId: "rs", frames: [], pendingProposal: null, pendingSubgraph: null, subgraphStack: [], ...cursor },
    }) as unknown as PersistedGraphState;
  const queued = [{ tool: "write_file", args: { path: "g.txt", content: "hi" } }];
  const sub = { id: "s", version: "1.0.0", entryNodeId: "r", nodes: [{ id: "r", kind: "act", tool: "read_file", args: { path: "x" } }], edges: [] };
  for (const [name, cursor] of [
    ["a pending sub-graph", { pendingSubgraph: { nodeId: "rs", manifest: sub, remainingProposals: queued } }],
    ["a running sub-graph frame", { subgraphStack: [{ nodeId: "rs", pathPrefix: "rs", manifest: sub, nestingDepth: 1, parentRetryMultiplier: 1, currentNodeId: "r", frames: [], parentCurrentNodeId: "rs", parentFrames: [], remainingProposals: queued }] }],
  ] as const) {
    test(name, () => {
      const p = base(cursor);
      const used = usedToolsOf(p, p.planEnvelope);
      const parity = verifyRegistrySnapshotParity(
        captureRegistrySnapshot(undefined, defaultRegistry()),
        undefined,
        createRegistry([readFileTool, { ...writeFileTool, version: "9.9.9" }]),
        used,
      );
      expect("changed" in parity && parity.changed).toEqual(["write_file"]);
    });
  }
});

describe("#28 interrupted-rollback retry does not accept a planted link as an absent path", () => {
  test("a dangling link planted where the first attempt unlinked a file is refused, not reported restored", async () => {
    const { root, stateDir } = scratch("rb-link");
    const db = openLog(":memory:");
    try {
      const m: GraphManifestSpec = {
        id: "u",
        version: "1.0.0",
        entryNodeId: "c1",
        nodes: [
          { id: "c1", kind: "checkpoint", label: "base" },
          { id: "w1", kind: "act", tool: "write_file", args: { path: "new.txt", content: "NEW" } },
          { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "new.txt" } },
          { id: "s1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "c1", to: "w1" },
          { from: "w1", to: "v1" },
          { from: "v1", to: "s1", when: "pass" },
        ],
      };
      expect((await runGraph(db, "u", m, { mode: "build", projectRoot: root, stateDir })).status).toBe("succeeded");
      const ckptId = (db.query("SELECT id FROM checkpoints WHERE run_id = 'u' AND label = 'base'").get() as { id: number }).id;
      db.exec(
        "CREATE TRIGGER rb_fail BEFORE INSERT ON events WHEN NEW.kind = 'rollback.completed' BEGIN SELECT RAISE(ABORT, 'injected'); END;",
      );
      await expect(rollbackToCheckpoint(db, "u", ckptId, { registry: defaultRegistry(), projectRoot: root, stateDir })).rejects.toThrow("injected");
      db.exec("DROP TRIGGER rb_fail;");
      expect(existsSync(join(root, "new.txt"))).toBe(false);

      symlinkSync(join(root, "no-such-target"), join(root, "new.txt"), (process.platform === "win32" ? "junction" : "file") as never);
      const retry = await rollbackToCheckpoint(db, "u", ckptId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      let linkSurvives = false;
      try {
        lstatSync(join(root, "new.txt"));
        linkSurvives = true;
      } catch {}
      expect(retry.ok && linkSurvives).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("#33 concurrent first open of a fresh database", () => {
  test("24 processes opening the same new file all succeed", async () => {
    const { base } = scratch("open-race");
    const eventLog = join(import.meta.dir, "..", "src", "core", "event-log.ts").replace(/\\/g, "/");
    const code = `import { openLog } from "${eventLog}"; openLog(process.argv[1]).close();`;
    for (let round = 0; round < 2; round++) {
      const dbPath = join(base, `race-${round}.db`);
      const procs = Array.from({ length: 24 }, () =>
        Bun.spawn([process.execPath, "-e", code, dbPath], { stdout: "pipe", stderr: "pipe" }),
      );
      const codes = await Promise.all(procs.map((p) => p.exited));
      const errors = await Promise.all(procs.map((p) => new Response(p.stderr).text()));
      const failed = errors.filter((_, i) => codes[i] !== 0).map((e) => e.split("\n").find((l) => /error/i.test(l)) ?? e.slice(0, 200));
      expect(failed).toEqual([]);
    }
  }, 120_000);
});

describe("#31 rollback does not mark a write logged during the rollback as rolled back", () => {
  test("a tool result appended mid-rollback blocks completion; a retry then restores the checkpoint", async () => {
    const { base, root, stateDir } = scratch("rb-late");
    const db = openLog(join(base, "harness.db"));
    try {
      startRun(db, "r1");
      const f = join(root, "f.txt");
      writeFileSync(f, "v0");
      const ckpt = createCheckpoint(db, "r1", { registry: defaultRegistry(), projectRoot: root, stateDir, label: "c0" });
      writeFileSync(f, "v1");
      appendEvent(
        db,
        "r1",
        "tool.result",
        {
          tool: "write_file",
          nodeId: "n1",
          ok: true,
          reversibility: "compensable",
          targetManifestRef: writeManifest(stateDir, { abs: f }),
          targetHash: hashCanonicalPath(f),
          output: { abs: f, existedBefore: true, preSha256: sha256Hex("v0"), postSha256: sha256Hex("v1"), backupBlobRef: storeBlob(stateDir, Buffer.from("v1")) },
        },
        { actor: "kernel" },
      );
      let lateSeq = -1;
      const registry = createRegistry([
        readFileTool,
        {
          ...writeFileTool,
          reversibility: "compensable" as const,
          compensate: {
            description: "test hook: a write lands while rollback runs",
            run: async () => {
              if (lateSeq !== -1) return;
              writeFileSync(f, "v2");
              lateSeq = appendEvent(
                db,
                "r1",
                "tool.result",
                {
                  tool: "write_file",
                  nodeId: "n1",
                  ok: true,
                  targetManifestRef: writeManifest(stateDir, { abs: f }),
                  targetHash: hashCanonicalPath(f),
                  output: { abs: f, existedBefore: true, preSha256: sha256Hex("v1"), postSha256: sha256Hex("v2") },
                },
                { actor: "kernel" },
              ).seq;
            },
          },
        },
      ]);
      const first = await rollbackToCheckpoint(db, "r1", ckpt.checkpointId, { projectRoot: root, stateDir, registry });
      expect(first.ok).toBe(false);
      expect(isSeqRolledBack(lateSeq, getRollbackIntervals(readRun(db, "r1")))).toBe(false);

      const retry = await rollbackToCheckpoint(db, "r1", ckpt.checkpointId, { projectRoot: root, stateDir, registry });
      expect(retry.ok).toBe(true);
      expect(readFileSync(f, "utf8")).toBe("v0");
      // The snapshot taken before the restore must hold the late write's bytes, or v2 is lost for good.
      const completed = readRun(db, "r1").filter((e) => e.kind === "rollback.completed").at(-1)!;
      const preId = (JSON.parse(completed.payload) as { preRestoreCheckpointId: number }).preRestoreCheckpointId;
      const preEv = db
        .query("SELECT e.payload FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.id = ?")
        .get(preId) as { payload: string };
      const preMf = readManifest<CheckpointManifest>(stateDir, (JSON.parse(preEv.payload) as { manifestRef: string }).manifestRef);
      const entry = preMf.entries.find((e) => e.absHash === hashCanonicalPath(f))!;
      expect(readBlob(stateDir, entry.blobRef!).toString("utf8")).toBe("v2");
    } finally {
      db.close();
    }
  });
});

describe("#30 constraints declared by an emitted sub-graph are enforced", () => {
  const parent = (constraints: { id: string; maxFiles: number }[]): GraphManifestSpec => ({
    id: "sub-con-parent",
    version: "1.0.0",
    tier: "plan",
    entryNodeId: "rs",
    ...(constraints.length ? { constraints } : {}),
    nodes: [
      {
        id: "rs",
        kind: "reason",
        declaredEffectClass: "file_write",
        maxSurface: { maxNodes: 4, maxEdges: 4, maxDepth: 2, allowedTools: ["write_file"], maxEffectClass: "file_write" },
      },
      { id: "st", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "rs", to: "st" }],
  });
  const emitTwoWrites = (constraintId: string) => {
    let emitted = false;
    return async (): Promise<ScriptedTurn> => {
      if (emitted) return { stopReason: "completed" };
      emitted = true;
      return {
        emitSubgraph: {
          id: "child",
          version: "1.0.0",
          entryNodeId: "w1",
          constraints: [{ id: constraintId, maxFiles: 1 }],
          nodes: [
            { id: "w1", kind: "act", tool: "write_file", args: { path: "a.txt", content: "one" } },
            { id: "w2", kind: "act", tool: "write_file", args: { path: "b.txt", content: "two" } },
          ],
          edges: [{ from: "w1", to: "w2" }],
        },
        stopReason: "completed",
      };
    };
  };

  for (const [name, top, id] of [
    ["a new constraint id", [] as { id: string; maxFiles: number }[], "sub-only"],
    ["a tightened top-level constraint", [{ id: "c1", maxFiles: 9 }], "c1"],
  ] as const) {
    test(`${name}: maxFiles 1 stops the second write`, async () => {
      const { root, stateDir } = scratch(`subcon-${id}`);
      const db = openLog(":memory:");
      try {
        const out = await runGraph(db, "sc", parent([...top]), {
          mode: "build",
          projectRoot: root,
          stateDir,
          approvePlan: true,
          provider: scripted(emitTwoWrites(id)),
        });
        expect(existsSync(join(root, "a.txt"))).toBe(true);
        expect(existsSync(join(root, "b.txt"))).toBe(false);
        const denied = out.events.filter((e) => e.kind === "tool.denied").map((e) => JSON.parse(e.payload).reason as string);
        expect(denied.some((r) => r.includes(`'${id}'`))).toBe(true);
      } finally {
        db.close();
      }
    });
  }
});

describe("#30 sub-graph constraints apply only while that sub-graph runs", () => {
  test("after the sub-graph returns, the parent's writes are not held to its maxFiles", async () => {
    const { root, stateDir } = scratch("subcon-scope");
    const db = openLog(":memory:");
    try {
      const m: GraphManifestSpec = {
        id: "sub-con-scope",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "w0",
        nodes: [
          { id: "w0", kind: "act", tool: "write_file", args: { path: "p0.txt", content: "p0" } },
          {
            id: "rs",
            kind: "reason",
            declaredEffectClass: "file_write",
            maxSurface: { maxNodes: 4, maxEdges: 4, maxDepth: 2, allowedTools: ["write_file"], maxEffectClass: "file_write" },
          },
          { id: "w3", kind: "act", tool: "write_file", args: { path: "p3.txt", content: "p3" } },
          { id: "w4", kind: "act", tool: "write_file", args: { path: "p4.txt", content: "p4" } },
          { id: "st", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "w0", to: "rs" },
          { from: "rs", to: "w3" },
          { from: "w3", to: "w4" },
          { from: "w4", to: "st" },
        ],
      };
      let emitted = false;
      const out = await runGraph(db, "scope", m, {
        mode: "build",
        projectRoot: root,
        stateDir,
        approvePlan: true,
        provider: scripted(async (): Promise<ScriptedTurn> => {
          if (emitted) return { stopReason: "completed" };
          emitted = true;
          return {
            emitSubgraph: {
              id: "child",
              version: "1.0.0",
              entryNodeId: "w1",
              constraints: [{ id: "sub-only", maxFiles: 2 }],
              nodes: [{ id: "w1", kind: "act", tool: "write_file", args: { path: "a.txt", content: "one" } }],
              edges: [],
            },
            stopReason: "completed",
          };
        }),
      });
      expect(out.events.filter((e) => e.kind === "tool.denied").map((e) => e.payload)).toEqual([]);
      for (const f of ["p0.txt", "a.txt", "p3.txt", "p4.txt"]) expect(existsSync(join(root, f))).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("#30 resume path: constraints of a sub-graph approved after an amendment pause are enforced", () => {
  test("maxFiles 1 from the approved sub-graph stops the second write", async () => {
    const { root, stateDir } = scratch("subcon-resume");
    const db = openLog(":memory:");
    try {
      const m: GraphManifestSpec = {
        id: "sub-con-parent",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "rs",
        nodes: [
          {
            id: "rs",
            kind: "reason",
            declaredEffectClass: "file_write",
            maxSurface: { maxNodes: 1, maxEdges: 0, maxDepth: 2, allowedTools: ["write_file"], maxEffectClass: "file_write" },
          },
          { id: "st", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "rs", to: "st" }],
      };
      let emitted = false;
      const modelHandler = async (): Promise<ScriptedTurn> => {
        if (emitted) return { stopReason: "completed" };
        emitted = true;
        return {
          emitSubgraph: {
            id: "child",
            version: "1.0.0",
            entryNodeId: "w1",
            constraints: [{ id: "sub-only", maxFiles: 1 }],
            nodes: [
              { id: "w1", kind: "act", tool: "write_file", args: { path: "a.txt", content: "one" } },
              { id: "w2", kind: "act", tool: "write_file", args: { path: "b.txt", content: "two" } },
            ],
            edges: [{ from: "w1", to: "w2" }],
          },
          stopReason: "completed",
        };
      };
      const common = { mode: "build" as const, projectRoot: root, stateDir, approvePlan: true, provider: scripted(modelHandler) };
      const paused = await runGraph(db, "scr", m, common);
      expect(paused.pauseReason).toBe("awaiting-amendment");
      const out = await resumeGraph(db, "scr", { ...common, approveAmendment: true, humanApprovalId: "amend-ok" });
      expect(existsSync(join(root, "a.txt"))).toBe(true);
      expect(existsSync(join(root, "b.txt"))).toBe(false);
      expect(out.events.some((e) => e.kind === "tool.denied" && e.payload.includes("'sub-only'"))).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("round 3 lead: the sk- secret pattern needs a word boundary", () => {
  test("ordinary ids ending in 'sk-<digits>' are not secrets; real sk- keys still are", () => {
    expect(containsSecretValue("task-12345678")).toBe(false);
    expect(containsSecretValue("see risk-20261117 and desk-00000042")).toBe(false);
    // Built at runtime so the clean scan does not flag this file.
    expect(containsSecretValue(`key ${"sk"}-abcdefgh12345`)).toBe(true);
    expect(containsSecretValue(`${"sk"}-ant-api03-abcdefgh`)).toBe(true);
  });
});
