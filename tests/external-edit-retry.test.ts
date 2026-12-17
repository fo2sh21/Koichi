import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { restoreSessionToCheckpoint } from "../src/core/store/user-restore.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("external edits win on a retried rewind", () => {
  test("the EXTERNAL_USER_EDIT checkpoint saved by a refusal does not let a plain retry overwrite the user's bytes", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-ext-retry-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const db = openLog(":memory:");
    try {
      startRun(db, "ses");
      startRun(db, "t1");
      db.exec("INSERT INTO proj_session_runs(run_id, turn_run_id, turn) VALUES ('ses', 't1', 1)");
      writeFileSync(join(root, "a.txt"), "v0");
      const c0 = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      const abs = join(root, "a.txt");
      const out = await writeFileTool.run({ path: "a.txt", content: "v1" }, { projectRoot: root, abs, stateDir });
      appendEvent(
        db,
        "t1",
        "tool.result",
        {
          tool: "write_file",
          ok: true,
          effectClass: "file_write",
          reversibility: "reversible",
          targetHash: hashCanonicalPath(abs),
          targetManifestRef: writeManifest(stateDir, { abs }),
          output: { ...(out as Record<string, unknown>), postSha256: sha256Hex(readFileSync(abs)) },
        },
        { actor: "tool" },
      );
      writeFileSync(abs, "user bytes");
      const opts = { registry: defaultRegistry(), projectRoot: root, stateDir };
      const first = await restoreSessionToCheckpoint(db, "ses", c0.checkpointId, opts);
      expect(first!.blocked).toBe(true);
      const second = await restoreSessionToCheckpoint(db, "ses", c0.checkpointId, opts);
      expect(second!.blocked).toBe(true);
      expect(second!.externalEdit!.paths).toEqual(["a.txt"]);
      expect(readFileSync(abs, "utf8")).toBe("user bytes");
    } finally {
      db.close();
    }
  });
});
