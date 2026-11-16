import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { readManifest } from "../src/core/state-dir.ts";
import { readPersistedState } from "../src/graph/engine/resume.ts";
import { runGraph, type PersistedGraphState } from "../src/graph/executor.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "lma-engine-")));
  dirs.push(d);
  return d;
}

function latestPlanBlob(db: ReturnType<typeof openLog>, runId: string, stateDir: string): PersistedGraphState {
  const ev = readRun(db, runId).filter((e) => e.kind === "plan.state").at(-1)!;
  return readManifest<PersistedGraphState>(stateDir, (JSON.parse(ev.payload) as { planRef: string }).planRef);
}

describe("persisted graph state version", () => {
  test("new blobs carry v: 1 (initial and pause)", async () => {
    const base = tmp();
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const db = openLog(":memory:");
    try {
      const manifest = buildDirectGraph({ id: "v", tool: "write_file", args: { path: join(base, "out.txt"), content: "x" } });
      const out = await runGraph(db, "v-run", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        outsideRootPolicy: { allowedRoots: [base] },
      });
      expect(out.status).toBe("paused");
      const refs = readRun(db, "v-run").filter((e) => e.kind === "plan.state");
      expect(refs.length).toBeGreaterThan(0);
      for (const e of refs) {
        const blob = readManifest<PersistedGraphState>(stateDir, (JSON.parse(e.payload) as { planRef: string }).planRef);
        expect(blob.v).toBe(1);
      }
      expect(latestPlanBlob(db, "v-run", stateDir).v).toBe(1);
    } finally {
      db.close();
    }
  });

  test("a blob without v reads as v1; a newer version is refused", () => {
    const old = { runId: "r" } as PersistedGraphState;
    expect(readPersistedState(old).v).toBe(1);
    expect(readPersistedState({ ...old, v: 1 }).v).toBe(1);
    expect(() => readPersistedState({ ...old, v: 2 } as unknown as PersistedGraphState)).toThrow(/newer than this code/);
  });
});
