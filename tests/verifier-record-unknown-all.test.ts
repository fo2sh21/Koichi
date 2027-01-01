import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { appendHookChanged, HOOK_CHANGED_MAX_FILES } from "../src/core/store/hook-changes.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { buildVerifierRecord } from "../src/core/verifier-record/record.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("buildVerifierRecord with truncated hook.changed", () => {
  test("counts test files as possibly touched when collectLoggedWrites reports unknownAll", () => {
    const base = mkdtempSync(join(tmpdir(), "lma-vrec-unk-"));
    dirs.push(base);
    const projectRoot = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(join(projectRoot, "tests"), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const rootReal = realpathSync(projectRoot);
    const testPath = join(rootReal, "tests", "a.test.ts");
    writeFileSync(testPath, "expect(1).toBe(1);\nexpect(2).toBe(2);\n");

    const db = openLog(":memory:");
    try {
      const registry = defaultRegistry();
      startRun(db, "r1");
      setRunStatus(db, "r1", "approved", "kernel");
      setRunStatus(db, "r1", "running", "kernel");
      createCheckpoint(db, "r1", { label: "PRE_TURN", projectRoot: rootReal, stateDir, registry });

      writeFileSync(testPath, "expect(1).toBe(1);\n");
      const files = Array.from({ length: HOOK_CHANGED_MAX_FILES + 1 }, (_, i) => ({
        path: `src/f-${i}.ts`,
        postSha256: "a".repeat(64),
      }));
      appendHookChanged(db, "r1", {
        hook: "big",
        hash: "h".repeat(64),
        when: "settled",
        projectRoot: rootReal,
        stateDir,
        files,
      });

      const afterSnap = snapshotWorkspace({ rootReal, stateDir });
      const rec = buildVerifierRecord(db, "r1", {
        stateDir,
        rootReal,
        treeRef: afterSnap.treeRef,
        registry,
        input: { ok: true, kind: "test" },
      });
      expect(rec.label).toBe("PASS (TEST_SUITE_MODIFIED)");
      expect(rec.suiteModified?.removedAssertions).toEqual([{ path: "tests/a.test.ts", lines: 1 }]);
    } finally {
      db.close();
    }
  });
});
