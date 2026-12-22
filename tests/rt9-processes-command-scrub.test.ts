import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { runProcsCommand } from "../src/runtime/cli-procs.ts";
import { saveDetachedRecords } from "../src/tools/run_cmd/bg-store.ts";

describe("processes command scrubbing", () => {
  test("keeps secrets out of processes.json and procs list output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-procs-scrub-"));
    try {
      const secret = ["sk-", "proj-", "SYNTHPROCS9876543210"].join("");
      saveDetachedRecords(dir, [
        {
          handle: "bg-test1234",
          pid: 999999,
          runId: "run-1",
          background: "detached",
          command: `echo ${secret}`,
          cwd: dir,
          startedAtMs: Date.now(),
          image: "bun.exe",
        },
      ]);
      const rawDisk = readFileSync(join(dir, "processes.json"), "utf8");
      expect(rawDisk).not.toContain(secret);
      const db = openLog(":memory:");
      try {
        const res = await runProcsCommand(["list"], { stateDir: dir, db });
        expect(JSON.stringify(res.output)).not.toContain(secret);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves ordinary commands on disk and in procs list", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-procs-plain-"));
    try {
      saveDetachedRecords(dir, [
        {
          handle: "bg-plain5678",
          pid: 999999,
          runId: "run-2",
          background: "detached",
          command: "node tick.mjs --verbose",
          cwd: dir,
          startedAtMs: Date.now(),
          image: "bun.exe",
        },
      ]);
      expect(JSON.parse(readFileSync(join(dir, "processes.json"), "utf8"))[0].command).toBe("node tick.mjs --verbose");
      const db = openLog(":memory:");
      try {
        const res = await runProcsCommand(["list"], { stateDir: dir, db });
        expect(res.output).toEqual([expect.objectContaining({ command: "node tick.mjs --verbose" })]);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
