import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { writeManifest } from "../src/core/state-dir.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), `lma-preturn-ext-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function checkpointRows(db: ReturnType<typeof openLog>, runId: string): { label: string; trigger: string; tree_ref: string }[] {
  return db
    .query("SELECT label, trigger, tree_ref FROM checkpoints WHERE run_id = ? ORDER BY id ASC")
    .all(runId) as { label: string; trigger: string; tree_ref: string }[];
}

describe("PRE_TURN external-edit hook", () => {
  test("a user edit between two PRE_TURN checkpoints records EXTERNAL_USER_EDIT before PRE_TURN", async () => {
    const { root, stateDir } = scratch("records");
    writeFileSync(join(root, "a.txt"), "v0");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
      const abs = join(root, "a.txt");
      const out = (await writeFileTool.run({ path: "a.txt", content: "v1" }, { projectRoot: root, abs, stateDir })) as {
        abs: string;
      };
      appendEvent(
        db,
        "r1",
        "tool.result",
        {
          tool: "write_file",
          ok: true,
          effectClass: "file_write",
          reversibility: "reversible",
          targetHash: hashCanonicalPath(out.abs),
          targetManifestRef: writeManifest(stateDir, { abs: out.abs }),
          output: out,
        },
        { actor: "tool" },
      );
      writeFileSync(abs, "user");
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
      const rows = checkpointRows(db, "r1");
      expect(rows.length).toBe(3);
      expect(rows[1].label).toBe("EXTERNAL_USER_EDIT");
      expect(rows[1].trigger).toBe("EXTERNAL_USER_EDIT");
      expect(rows[2].label).toBe("PRE_TURN");
      expect(rows[1].tree_ref).toBe(rows[2].tree_ref);
      const created = readRun(db, "r1").filter((e) => e.kind === "checkpoint.created");
      const extPayload = JSON.parse(created[1].payload) as { externalEditPaths?: string[] };
      expect(extPayload.externalEditPaths).toEqual(["a.txt"]);
    } finally {
      db.close();
    }
  });

  test("no user edit means no extra checkpoint row", () => {
    const { root, stateDir } = scratch("clean");
    writeFileSync(join(root, "a.txt"), "v0");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
      const before = checkpointRows(db, "r1").length;
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
      const rows = checkpointRows(db, "r1");
      expect(rows.length).toBe(before + 1);
      expect(rows[rows.length - 1].label).toBe("PRE_TURN");
    } finally {
      db.close();
    }
  });
});
