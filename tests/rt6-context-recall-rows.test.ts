import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { contextFileTool } from "../src/tools/context-file.ts";
import { contextExpandTool } from "../src/tools/context.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("context_file finds a checkpointed file case-insensitively on Windows", () => {
  if (process.platform !== "win32") return;
  const base = mkdtempSync(join(tmpdir(), "rt6-ctx-case-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "src", "Foo.ts"), "export const x = 1;\n");

  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const ck = createCheckpoint(db, "r", { registry: defaultRegistry(), label: "base", projectRoot: root, stateDir });
    rmSync(join(root, "src", "Foo.ts"));
    const out = contextFileTool.run({ path: "src/foo.ts", at: ck.seq }, { projectRoot: root, runId: "r", log: db, stateDir }) as {
      found: boolean;
      existed?: boolean;
      changedSince?: string;
      content?: string;
    };
    expect(out.found).toBe(true);
    expect(out.existed).toBe(true);
    expect(out.changedSince).toBe("deleted");
    expect(out.content).toBe("export const x = 1;\n");
  } finally {
    db.close();
  }
});

test("context_expand keeps a repeated identical transcript row", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    appendTranscript(db, "r", [{ source: "user", item: { kind: "user_text", text: "yes" } }]);
    const mid = appendEvent(db, "r", "tool.result", { tool: "run_cmd", ok: true, output: { stdout: "step 1" } }, { actor: "kernel" }).seq;
    const secondUserSeq = appendTranscript(db, "r", [{ source: "user", item: { kind: "user_text", text: "yes" } }]).event.seq;

    const out = contextExpandTool.run({ handle: `s${mid}-${secondUserSeq}` }, { projectRoot: ".", runId: "r", log: db }) as {
      found: boolean;
      content?: string;
    };
    expect(out.found).toBe(true);
    expect(out.content).toContain(`#${secondUserSeq} user: yes`);
  } finally {
    db.close();
  }
});
