import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("Repro 4: newInputs duplicates scrubbed prompt on every loop turn", () => {
  test("a prompt containing a redacted secret is only appended once", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-rt1-a4-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const db = openLog(":memory:");
    const profile = { ...OPENCODE_GO, passBack: "none" as const, instructionFiles: "off" as const };
    const secret = ["sk", "ant", "secret1234567890"].join("-");
    const manifest: GraphManifestSpec = {
      id: "repro-secret-prompt",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-1",
      nodes: [
        { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, prompt: `check ${secret}`, terminationCondition: { op: "eq", path: "done", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    };

    const provider = createStubProvider([
      stubTurn({ text: "t0", calls: [{ name: "current_time", args: {} }] }),
      stubTurn({ text: "t1", calls: [{ name: "current_time", args: {} }] }),
      stubTurn({ text: "done" }),
    ]);

    const out = await runGraph(db, "repro-a4", manifest, { mode: "build", projectRoot: root, stateDir, provider, profile });
    expect(out.status).toBe("succeeded");

    const userItems = projectedTranscript(db, "repro-a4")
      .map((r) => loadTranscriptItem(db, r.blob_ref))
      .filter((i) => i.kind === "user_text");
    expect(userItems).toHaveLength(1);
    db.close();
  });
});
