import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { readManifest } from "../src/core/state-dir.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { findLatestPlanStateRef } from "../src/graph/engine/resume.ts";
import type { PersistedGraphState } from "../src/graph/engine/types.ts";
import { buildDirectGraph, type GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-readset-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  return { base, root, stateDir, db: openLog(":memory:") };
}

const loop = (allowOutsideRoot = false): GraphManifestSpec => ({
  id: "readset-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  planEnvelope: {
    allowedTools: ["read_file", "write_file"],
    maxEffectClass: "persistent_effect",
    allowOutsideRoot,
  },
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "file_write", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

const registry = createRegistry([readFileTool, writeFileTool]);

const evts = (db: ReturnType<typeof openLog>, runId: string, kind: string) =>
  readRun(db, runId).filter((e) => e.kind === kind);
const deniedReasons = (db: ReturnType<typeof openLog>, runId: string) =>
  evts(db, runId, "tool.denied").map((e) => (JSON.parse(e.payload) as { reason: string }).reason);

async function confirmUnverified(
  db: ReturnType<typeof openLog>,
  runId: string,
  opts: Parameters<typeof resumeGraph>[2] & { humanApprovalId: string },
) {
  const confirmed = await resumeGraph(db, runId, opts);
  expect(confirmed.status).toBe("succeeded");
  return confirmed;
}

describe("read set and read-before-write", () => {
  test("a model write_file over an existing unread file is refused", async () => {
    const { root, stateDir, db } = setup("unread");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "w1", name: "write_file", args: { path: "a.txt", content: "model" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "rs-unread", loop(), { mode: "build", projectRoot: root, stateDir, provider, registry });
    expect(out.status).toBe("succeeded");
    expect(deniedReasons(db, "rs-unread")).toEqual(["read a.txt before writing it"]);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("alpha");
    expect(verifyProjections(db, "rs-unread").ok).toBe(true);
    db.close();
  });

  test("a write after a read is allowed", async () => {
    const { root, stateDir, db } = setup("read-then-write");
    const provider = createStubProvider((_req, turn) =>
      turn === 0
        ? stubTurn({ calls: [{ id: "r1", name: "read_file", args: { path: "a.txt" } }] })
        : turn === 1
          ? stubTurn({ calls: [{ id: "w1", name: "write_file", args: { path: "a.txt", content: "model" } }] })
          : stubTurn({ text: "done" }),
    );
    const out = await runGraph(db, "rs-allowed", loop(), { mode: "build", projectRoot: root, stateDir, provider, registry });
    expect(out.status).toBe("paused");
    expect(deniedReasons(db, "rs-allowed")).toEqual([]);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("model");
    await confirmUnverified(db, "rs-allowed", { mode: "build", projectRoot: root, stateDir, provider, registry, humanApprovalId: "h-rs-allowed" });
    expect(verifyProjections(db, "rs-allowed").ok).toBe(true);
    db.close();
  });

  test("a file changed on disk after the read is refused as stale", async () => {
    const { root, stateDir, db } = setup("stale");
    const provider = createStubProvider((_req, turn) => {
      if (turn === 0) return stubTurn({ calls: [{ id: "r1", name: "read_file", args: { path: "a.txt" } }] });
      if (turn === 1) {
        writeFileSync(join(root, "a.txt"), "external");
        return stubTurn({ calls: [{ id: "w1", name: "write_file", args: { path: "a.txt", content: "model" } }] });
      }
      return stubTurn({ text: "done" });
    });
    const out = await runGraph(db, "rs-stale", loop(), { mode: "build", projectRoot: root, stateDir, provider, registry });
    expect(out.status).toBe("succeeded");
    expect(deniedReasons(db, "rs-stale")).toEqual(["a.txt changed since it was read; read it again"]);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("external");
    expect(verifyProjections(db, "rs-stale").ok).toBe(true);
    db.close();
  });

  test("a new file needs no read", async () => {
    const { root, stateDir, db } = setup("new-file");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "w1", name: "write_file", args: { path: "new.txt", content: "fresh" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "rs-new", loop(), { mode: "build", projectRoot: root, stateDir, provider, registry });
    expect(out.status).toBe("paused");
    expect(deniedReasons(db, "rs-new")).toEqual([]);
    expect(readFileSync(join(root, "new.txt"), "utf8")).toBe("fresh");
    await confirmUnverified(db, "rs-new", { mode: "build", projectRoot: root, stateDir, provider, registry, humanApprovalId: "h-rs-new" });
    expect(verifyProjections(db, "rs-new").ok).toBe(true);
    db.close();
  });

  test("the read set survives pause and resume with an outside-root ask in between", async () => {
    const { base, root, stateDir, db } = setup("pause-resume");
    const ext = join(base, "ext");
    mkdirSync(ext, { recursive: true });
    const provider = createStubProvider((_req, turn) => {
      if (turn === 0) {
        return stubTurn({
          calls: [
            { id: "r1", name: "read_file", args: { path: "a.txt" } },
            { id: "w1", name: "write_file", args: { path: join(ext, "x.txt"), content: "outside" } },
          ],
        });
      }
      if (turn === 1) return stubTurn({ calls: [{ id: "w2", name: "write_file", args: { path: "a.txt", content: "after-resume" } }] });
      return stubTurn({ text: "done" });
    });
    const opts = { mode: "build" as const, projectRoot: root, stateDir, provider, registry, outsideRootPolicy: { allowedRoots: [ext] } };
    const first = await runGraph(db, "rs-pause", loop(true), opts);
    expect(first.status).toBe("paused");
    const planRef = findLatestPlanStateRef(db, "rs-pause");
    expect(typeof planRef).toBe("string");
    const saved = readManifest<PersistedGraphState>(stateDir, planRef!);
    const keys = Object.keys(saved.readSet ?? {});
    expect(keys).toHaveLength(1);
    expect(keys[0]!.endsWith("a.txt")).toBe(true);
    const resumed = await resumeGraph(db, "rs-pause", { ...opts, humanApprovalId: "h-rs-1" });
    expect(resumed.status).toBe("paused");
    await confirmUnverified(db, "rs-pause", { ...opts, humanApprovalId: "h-rs-2" });
    expect(deniedReasons(db, "rs-pause")).toEqual([]);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("after-resume");
    expect(readFileSync(join(ext, "x.txt"), "utf8")).toBe("outside");
    expect(verifyProjections(db, "rs-pause").ok).toBe(true);
    db.close();
  });

  test("a manifest act write over an existing file is unaffected", async () => {
    const { root, stateDir, db } = setup("act");
    const out = await runGraph(db, "rs-act", buildDirectGraph({ id: "rs-act", tool: "write_file", args: { path: "a.txt", content: "direct" } }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      approvePlan: true,
    });
    expect(out.status).toBe("succeeded");
    expect(deniedReasons(db, "rs-act")).toEqual([]);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("direct");
    expect(verifyProjections(db, "rs-act").ok).toBe(true);
    db.close();
  });

  test("a second write without a new read is allowed: the first write sets the entry", async () => {
    const { root, stateDir, db } = setup("rewrite");
    expect(existsSync(join(root, "b.txt"))).toBe(false);
    const provider = createStubProvider((_req, turn) => {
      if (turn === 0) return stubTurn({ calls: [{ id: "w1", name: "write_file", args: { path: "b.txt", content: "one" } }] });
      if (turn === 1) return stubTurn({ calls: [{ id: "w2", name: "write_file", args: { path: "b.txt", content: "two" } }] });
      return stubTurn({ text: "done" });
    });
    const out = await runGraph(db, "rs-rewrite", loop(), { mode: "build", projectRoot: root, stateDir, provider, registry });
    expect(out.status).toBe("paused");
    expect(deniedReasons(db, "rs-rewrite")).toEqual([]);
    expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("two");
    await confirmUnverified(db, "rs-rewrite", { mode: "build", projectRoot: root, stateDir, provider, registry, humanApprovalId: "h-rs-rewrite" });
    expect(verifyProjections(db, "rs-rewrite").ok).toBe(true);
    db.close();
  });
});
