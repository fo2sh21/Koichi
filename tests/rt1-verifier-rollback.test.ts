import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { activeVerifierErrors } from "../src/graph/gate.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("Repro 8: activeVerifierErrors includes verifier.failed events that were rolled back", () => {
  test("rolled-back verifier.failed does not remain an active unresolved verifier error", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-rt1-a8-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "a.txt"), "ok");

    const db = openLog(":memory:");
    startRun(db, "repro-a8");
    const ckpt = createCheckpoint(db, "repro-a8", { registry: defaultRegistry(), label: "base", projectRoot: root, stateDir });
    appendEvent(
      db,
      "repro-a8",
      "verifier.failed",
      { nodeId: "ver-1", targetNodeId: "t1", reason: "stale failure before rollback" },
      { actor: "kernel" },
    );
    const rb = await rollbackToCheckpoint(db, "repro-a8", ckpt.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
    expect(rb.ok).toBe(true);

    const errs = activeVerifierErrors(readRun(db, "repro-a8"));
    expect(errs).toEqual([]);
    db.close();
  });
});
