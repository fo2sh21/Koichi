import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("a turn whose prompt repeats an earlier turn's prompt still delivers it once to the model", async () => {
  const base = mkdtempSync(join(tmpdir(), "lma-repeat-prompt-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  try {
    const opts = { mode: "build" as const, projectRoot: root, stateDir };
    await runGraph(db, "rp-1", buildReActGraph({ id: "rp-1", tier: "direct", prompt: "continue" }), {
      ...opts,
      provider: scripted([{ finalAnswer: "first", stopReason: "completed" }]),
    });
    await runGraph(db, "rp-2", buildReActGraph({ id: "rp-2", tier: "direct", prompt: "continue" }), {
      ...opts,
      provider: scripted([
        { proposals: [{ tool: "read_file", args: { path: "missing.txt" } }], stopReason: "continue" },
        { finalAnswer: "second", stopReason: "completed" },
      ]),
      handover: { fromRunId: "rp-1" },
    });
    const users = projectedTranscript(db, "rp-2")
      .filter((r) => r.superseded_by === null)
      .map((r) => loadTranscriptItem(db, r.blob_ref))
      .filter((i) => i.kind === "user_text" && i.text === "continue");
    expect(users.length).toBe(2);
  } finally {
    db.close();
  }
});
