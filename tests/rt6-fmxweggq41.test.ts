import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("rt6 fmxweggq41: forked session gets its own scratch folder note", () => {
  test("handover with a different scratchDir does not keep the stale scratch note as current", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-rt6-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const oldScratch = "/scratch/old-session";
    const newScratch = "/scratch/new-session";
    const db = openLog(":memory:");
    try {
      const firstProvider = createStubProvider(() => stubTurn({ text: "done" }));
      const first = await runGraph(db, "old-session-t1", buildReActGraph({ id: "old-session-t1", prompt: "hi" }), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: firstProvider,
        scratchDir: oldScratch,
      });
      expect(first.status).toBe("succeeded");
      expect(JSON.stringify(firstProvider.requests[0]!.body)).toContain(oldScratch);

      // A fork/handover starts a new session (new scratch folder) while carrying the old transcript.
      const secondProvider = createStubProvider(() => stubTurn({ text: "continued" }));
      const second = await runGraph(db, "new-session-t1", buildReActGraph({ id: "new-session-t1", prompt: "continue" }), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: secondProvider,
        scratchDir: newScratch,
        handover: { fromRunId: "old-session-t1" },
      });
      expect(second.status).toBe("succeeded");
      const body = JSON.stringify(secondProvider.requests[0]!.body);
      expect(body).toContain(newScratch);
      expect(body).not.toContain(oldScratch);
    } finally {
      db.close();
    }
  });
});
