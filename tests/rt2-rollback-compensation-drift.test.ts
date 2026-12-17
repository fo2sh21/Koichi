import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { writeManifest } from "../src/core/state-dir.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string) {
  const base = mkdtempSync(join(tmpdir(), `rt2-c-comp-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

describe("interrupted rollback after nodeComp.tool execution", () => {
  test("retry after crash following compensation.succeeded does not fail with false drift on the compensated file", async () => {
    const { base, root, stateDir } = scratch("comp-drift");
    const db = openLog(join(base, "harness.db"));
    try {
      startRun(db, "r-comp");
      const a = join(root, "a.txt");
      const marker = join(root, "comp-state.txt");
      writeFileSync(a, "A0");
      writeFileSync(marker, "UNCOMPENSATED");

      const ckpt = createCheckpoint(db, "r-comp", { registry: defaultRegistry(), projectRoot: root, stateDir, label: "c0" });

      const planRef = writeManifest(stateDir, {
        manifest: {
          nodes: [
            {
              id: "n1",
              compensate: {
                description: "mark compensated via write_file",
                tool: "write_file",
                args: { path: "comp-state.txt", content: "COMPENSATED" },
              },
            },
          ],
        },
        planEnvelope: {
          allowedTools: ["write_file"],
          maxEffectClass: "file_write",
        },
      });
      appendEvent(db, "r-comp", "plan.state", { planRef }, { actor: "kernel" });

      const outA = await writeFileTool.run({ path: "a.txt", content: "A1" }, { projectRoot: root, abs: a, stateDir });
      appendEvent(
        db,
        "r-comp",
        "tool.result",
        {
          tool: "write_file",
          nodeId: "n1",
          ok: true,
          effectClass: "file_write",
          reversibility: "compensable",
          targetHash: hashCanonicalPath(a),
          targetManifestRef: writeManifest(stateDir, { abs: a }),
          output: outA,
        },
        { actor: "tool" },
      );

      db.exec("CREATE TRIGGER rb_fail BEFORE INSERT ON events WHEN NEW.kind = 'rollback.completed' BEGIN SELECT RAISE(ABORT, 'crash-after-comp'); END;");
      await expect(rollbackToCheckpoint(db, "r-comp", ckpt.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir })).rejects.toThrow("crash-after-comp");
      db.exec("DROP TRIGGER rb_fail;");

      expect(readFileSync(a, "utf8")).toBe("A0");
      expect(readFileSync(marker, "utf8")).toBe("COMPENSATED");

      const retry = await rollbackToCheckpoint(db, "r-comp", ckpt.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(retry.ok).toBe(true);
    } finally {
      db.close();
    }
  });
});
