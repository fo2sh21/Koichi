import { defaultRegistry } from "../src/tools/registry.ts";
import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, setRunStatus, startRun, sweepOrphans } from "../src/core/event-log.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { setAlwaysAllow } from "../src/gateway/gateway.ts";
import { executeVerifyNode } from "../src/graph/verifier.ts";

function tmp(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "lma-kfix-")));
}

describe("sweepOrphans re-checks status inside the transaction", () => {
  test("run finished between selection and sweep is skipped; other orphan still swept", () => {
    const dir = tmp();
    const db = openLog(join(dir, "runs.db"));
    try {
      for (const id of ["A", "B"]) {
        startRun(db, id);
        setRunStatus(db, id, "approved", "kernel");
        setRunStatus(db, id, "running", "kernel");
      }
      const swept = sweepOrphans(db, undefined, {
        stateDir: join(dir, "state"),
        _beforeSweepRun: (runId) => {
          if (runId === "A") setRunStatus(db, "A", "succeeded", "kernel");
        },
      });
      expect(swept).toEqual(["B"]);
      const status = (id: string) => (db.query("SELECT status FROM runs WHERE id = ?").get(id) as { status: string }).status;
      expect(status("A")).toBe("succeeded");
      expect(status("B")).toBe("interrupted");
      expect(readRun(db, "A").some((e) => e.kind === "run.status" && e.payload.includes("interrupted"))).toBe(false);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("VerifyNode honours persisted per-run always-allow", () => {
  test("file_hash outside root passes after setAlwaysAllow", async () => {
    const dir = tmp();
    const root = join(dir, "proj");
    const outside = join(dir, "outside");
    mkdirSync(root);
    mkdirSync(outside);
    const file = join(outside, "f.txt");
    writeFileSync(file, "hello");
    const db = openLog(join(dir, "runs.db"));
    try {
      startRun(db, "r1");
      const run = () =>
        executeVerifyNode({ registry: defaultRegistry(),
          db,
          runId: "r1",
          nodeId: "v",
          projectRoot: root,
          allowedRoots: [root, outside],
          spec: { verifierKind: "file_hash", path: file, expectedSha256: sha256Hex(Buffer.from("hello")) },
        });
      expect((await run()).passed).toBe(false);
      setAlwaysAllow(db, "r1", true, "user");
      const out = await run();
      expect(out.reason).toBe("file_hash matched");
      expect(out.passed).toBe(true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("persisted always-allow does not widen reads beyond allowedRoots or into secret paths", async () => {
    const dir = tmp();
    const root = join(dir, "proj");
    const outside = join(dir, "outside");
    const elsewhere = join(dir, "elsewhere");
    for (const d of [root, outside, elsewhere]) mkdirSync(d);
    writeFileSync(join(elsewhere, "f.txt"), "x");
    writeFileSync(join(outside, ".env"), "SECRET=1");
    const db = openLog(join(dir, "runs.db"));
    try {
      startRun(db, "r2");
      setAlwaysAllow(db, "r2", true, "user");
      const verify = (path: string, verifierKind: "file_hash" | "json_valid") =>
        executeVerifyNode({ registry: defaultRegistry(), db, runId: "r2", nodeId: "v", projectRoot: root, allowedRoots: [root, outside], spec: { verifierKind, path } });
      for (const kind of ["file_hash", "json_valid"] as const) {
        expect((await verify(join(elsewhere, "f.txt"), kind)).passed).toBe(false);
        const secret = await verify(join(outside, ".env"), kind);
        expect(secret.passed).toBe(false);
        expect(secret.reason).toContain("restricted");
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("sweepOrphans with a concurrent sweeper", () => {
  test("run already interrupted by another sweeper is skipped without throwing", () => {
    const dir = tmp();
    const db = openLog(join(dir, "runs.db"));
    try {
      for (const id of ["A", "B"]) {
        startRun(db, id);
        setRunStatus(db, id, "approved", "kernel");
        setRunStatus(db, id, "running", "kernel");
      }
      const swept = sweepOrphans(db, undefined, {
        stateDir: join(dir, "state"),
        _beforeSweepRun: (runId) => {
          if (runId === "A") sweepOrphans(db, "B", { stateDir: join(dir, "state") }); // the other sweeper interrupts A first
        },
      });
      expect(swept).toEqual(["B"]);
      const status = (id: string) => (db.query("SELECT status FROM runs WHERE id = ?").get(id) as { status: string }).status;
      expect(status("A")).toBe("interrupted");
      expect(readRun(db, "A").filter((e) => e.kind === "run.status" && e.payload.includes("interrupted")).length).toBe(1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
