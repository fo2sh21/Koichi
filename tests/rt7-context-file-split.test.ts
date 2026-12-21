import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

test(">1MiB context_file does not leak encoded value across 6000-char boundary or grep oracle", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rt7-c02-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const fakeKey = ["github", "pat", "SYNTH1234567890abcdefghij"].join("_");
  const b64 = Buffer.from(fakeKey, "utf8").toString("base64");
  const body = "a".repeat(6000 - 16) + b64 + "b".repeat(1_100_000);
  writeFileSync(join(root, "big.txt"), body);

  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const ck = createCheckpoint(db, "r", { registry: defaultRegistry(), label: "big", projectRoot: root, stateDir });
    const ctx = { projectRoot: root, runId: "r", log: db, stateDir };
    const p0 = contextFileTool.run({ path: "big.txt", at: ck.seq, offset: 0 }, ctx) as { content: string };
    const p1 = contextFileTool.run({ path: "big.txt", at: ck.seq, offset: 6000 }, ctx) as { content: string };
    const reconstructed = p0.content.slice(-16) + p1.content.slice(0, b64.length - 16);
    expect(reconstructed).not.toBe(b64);

    const g = contextFileTool.run({ path: "big.txt", at: ck.seq, grep: b64.slice(0, 12) }, ctx) as { matches?: number };
    expect(g.matches).toBe(0);
  } finally {
    db.close();
  }
});
