import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { contextFileTool } from "../src/tools/context-file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "lma-ctxfile-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

type Out = { found: boolean; content?: string; changedSince?: string; checkpoint?: string; existed?: boolean; error?: string };

describe("context_file", () => {
  test("shows a file as it was at a past checkpoint and says whether it changed since", () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      writeFileSync(join(root, "src", "parse.ts"), "export const v = 1;\n");
      writeFileSync(join(root, "src", "same.ts"), "unchanged\n");
      const first = createCheckpoint(db, "r", { registry: defaultRegistry(), label: "before", projectRoot: root, stateDir });
      writeFileSync(join(root, "src", "parse.ts"), "export const v = 2;\n");
      writeFileSync(join(root, "src", "new.ts"), "new\n");
      const second = createCheckpoint(db, "r", { registry: defaultRegistry(), label: "after", projectRoot: root, stateDir });
      unlinkSync(join(root, "src", "same.ts"));
      const ctx = { projectRoot: root, runId: "r", log: db, stateDir };

      const old = contextFileTool.run({ path: "src/parse.ts", at: first.seq }, ctx) as Out;
      expect(old).toMatchObject({ found: true, existed: true, changedSince: "changed", checkpoint: `#${first.seq} before` });
      expect(old.content).toBe("export const v = 1;\n");

      const later = contextFileTool.run({ path: "src/parse.ts", at: second.seq + 5 }, ctx) as Out;
      expect(later).toMatchObject({ changedSince: "unchanged", content: "export const v = 2;\n" });

      expect(contextFileTool.run({ path: "src/same.ts", at: first.seq }, ctx)).toMatchObject({ changedSince: "deleted", content: "unchanged\n" });
      expect(contextFileTool.run({ path: "src/new.ts", at: first.seq }, ctx)).toMatchObject({ found: true, existed: false, changedSince: "created" });
      expect(contextFileTool.run({ path: "src/parse.ts", at: first.seq - 1 }, ctx)).toMatchObject({ found: false });
      expect(contextFileTool.run({ path: "../outside.txt", at: second.seq }, ctx)).toMatchObject({ found: false });
      expect(contextFileTool.run({ path: "src/parse.ts", at: second.seq }, { ...ctx, stateDir: undefined })).toMatchObject({ found: false });
    } finally {
      db.close();
    }
  });
});
