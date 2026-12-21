import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KERNEL_INSTRUCTIONS } from "../src/context/compiler.ts";
import { scrubTranscriptItem } from "../src/core/transcript.ts";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const SCRATCH_SENTENCE =
  "Put throwaway files you create (probes, captured output, one-off scripts) in the scratch folder, never in the project. Do not delete or move files you did not create unless the user asks.";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("scratch model context", () => {
  test("the kernel carries the scratch rule and the compiled context carries the path", async () => {
    expect(KERNEL_INSTRUCTIONS).toContain(SCRATCH_SENTENCE);
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-scratch-ctx-")));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const scratchDir = join(base, "sess-ctx");
    mkdirSync(scratchDir, { recursive: true });
    const db = openLog(":memory:");
    try {
      const provider = createStubProvider(() => stubTurn({ text: "done" }));
      const out = await runGraph(db, "scratch-ctx", buildReActGraph({ id: "scratch-ctx", prompt: "hi" }), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        scratchDir,
      });
      expect(out.status).toBe("succeeded");
      expect(provider.requests.length).toBeGreaterThan(0);
      const firstBody = JSON.stringify(provider.requests[0]!.body);
      const sent = scrubTranscriptItem({ kind: "note", text: scratchDir }).item;
      expect(firstBody).toContain(JSON.stringify(sent.kind === "note" ? sent.text : "").slice(1, -1));
      expect(firstBody).toContain(SCRATCH_SENTENCE);
    } finally {
      db.close();
    }
  });

  test("the pinned kernel prefix never carries a session path", () => {
    expect(KERNEL_INSTRUCTIONS).not.toContain(tmpdir());
  });
});
