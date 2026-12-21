import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("context_file scrubs encoded values on the returned page window for files over 1 MiB", () => {
  const base = mkdtempSync(join(tmpdir(), "rt6-ctx-big-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const fakeKey = ["sk", "proj", "SYNTH1234567890abcdef"].join("-");
  const b64 = Buffer.from(fakeKey, "utf8").toString("base64");
  const body = `${"a".repeat(1_100_000)}\nval=${b64}\n`;
  writeFileSync(join(root, "big.txt"), body);

  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const ck = createCheckpoint(db, "r", { registry: defaultRegistry(), label: "big", projectRoot: root, stateDir });
    const ctx = { projectRoot: root, runId: "r", log: db, stateDir };

    const out = contextFileTool.run({ path: "big.txt", at: ck.seq, grep: "val=" }, ctx) as {
      found: boolean;
      content?: string;
    };
    expect(out.found).toBe(true);
    expect(out.content ?? "").not.toContain(b64);
  } finally {
    db.close();
  }
});
