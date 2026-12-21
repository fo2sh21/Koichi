import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { contextFileTool } from "../src/tools/context-file.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("context_file rejects symlinks and junctions pointing outside projectRoot", () => {
  const base = mkdtempSync(join(tmpdir(), "rt6-ctx-sym-"));
  dirs.push(base);
  const root = join(base, "proj");
  const outside = join(base, "outside");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  writeFileSync(join(outside, "note.txt"), "OUTSIDE_PROJECT_DATA\n");
  symlinkSync(outside, join(root, "escape_link"), process.platform === "win32" ? "junction" : "dir");

  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const ck = createCheckpoint(db, "r", { registry: defaultRegistry(), label: "base", projectRoot: root, stateDir });
    const ctx = { projectRoot: root, runId: "r", log: db, stateDir };

    const existsProbe = contextFileTool.run({ path: "escape_link/note.txt", at: ck.seq }, ctx) as {
      found: boolean;
      changedSince?: string;
      error?: string;
    };
    const absentProbe = contextFileTool.run({ path: "escape_link/missing.txt", at: ck.seq }, ctx) as {
      found: boolean;
      changedSince?: string;
      error?: string;
    };

    expect({
      existsFound: existsProbe.found,
      existsError: existsProbe.error,
      existsChangedSince: existsProbe.changedSince,
      absentFound: absentProbe.found,
      absentError: absentProbe.error,
      absentChangedSince: absentProbe.changedSince,
    }).toEqual({
      existsFound: false,
      existsError: "path must be inside the project",
      existsChangedSince: undefined,
      absentFound: false,
      absentError: "path must be inside the project",
      absentChangedSince: undefined,
    });
  } finally {
    db.close();
  }
});
