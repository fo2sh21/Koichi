import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { sha256Hex, storeBlob, writeManifest } from "../src/core/state-dir.ts";
import { verifyCompletionIntegrity } from "../src/graph/verifier.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string) {
  const base = mkdtempSync(join(tmpdir(), `rt-d-rb-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

describe("rollback mid-flight unconfirmed_effect", () => {
  test("unconfirmed_effect landing mid-rollback must block rollback instead of being swallowed", async () => {
    const { base, root, stateDir } = scratch("unconfirmed");
    const db = openLog(join(base, "harness.db"));
    try {
      startRun(db, "r1");
      const f = join(root, "f.txt");
      writeFileSync(f, "v0");
      const ckpt = createCheckpoint(db, "r1", { registry: defaultRegistry(), projectRoot: root, stateDir, label: "c0" });
      writeFileSync(f, "v1");
      appendEvent(
        db,
        "r1",
        "tool.result",
        {
          tool: "write_file",
          nodeId: "n1",
          ok: true,
          reversibility: "compensable",
          targetManifestRef: writeManifest(stateDir, { abs: f }),
          targetHash: hashCanonicalPath(f),
          output: { abs: f, existedBefore: true, preSha256: sha256Hex("v0"), postSha256: sha256Hex("v1"), backupBlobRef: storeBlob(stateDir, Buffer.from("v1")) },
        },
        { actor: "kernel" },
      );

      let injected = false;
      const registry = createRegistry([
        readFileTool,
        {
          ...writeFileTool,
          reversibility: "compensable" as const,
          compensate: {
            description: "simulate concurrent unconfirmed_effect landing mid-rollback",
            run: async () => {
              if (injected) return;
              injected = true;
              appendEvent(
                db,
                "r1",
                "unconfirmed_effect",
                { reason: "concurrent_timeout_mid_rollback" },
                { actor: "kernel" },
              );
            },
          },
        },
      ]);

      const rb = await rollbackToCheckpoint(db, "r1", ckpt.checkpointId, { projectRoot: root, stateDir, registry });
      expect(rb.ok).toBe(false);
      expect(verifyCompletionIntegrity(db, "r1", stateDir).ok).toBe(false);
    } finally {
      db.close();
    }
  });
});
