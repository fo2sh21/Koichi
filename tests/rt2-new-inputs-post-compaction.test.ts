import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO, type DialectProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\n${s} notes`).join("\n");
type Msg = { role: string; content?: unknown };
const isSummaryRequest = (r: CompiledRequest) =>
  String((r.body.messages as Msg[]).at(-1)?.content ?? "").includes("Stop working on the task");

describe("rt2: newInputs does not re-append a node prompt after compaction supersedes it", () => {
  test("a second node's prompt is not re-appended as a duplicate user_text item after compaction in that node", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-r2-a7-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "big.txt"), "x".repeat(4_000));

    const db = openLog(":memory:");
    const profile: DialectProfile = {
      ...OPENCODE_GO,
      passBack: "none",
      instructionFiles: "off",
      governor: { effectiveWindow: 10_000 },
    };
    const manifest: GraphManifestSpec = {
      id: "multi-node-compact-prompt",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "r1",
      nodes: [
        { id: "r1", kind: "reason", declaredEffectClass: "read", prompt: "Phase 1: orient" },
        {
          id: "loop-2",
          kind: "loop",
          declaredEffectClass: "read",
          prompt: "Phase 2: inspect big.txt",
          maxIterations: 5,
          terminationCondition: { op: "eq", path: "done", value: true },
        },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "r1", to: "loop-2" },
        { from: "loop-2", to: "stop-1" },
      ],
    };

    let compacted = false;
    let loopTurn = 0;
    const provider = createStubProvider((req, turn) => {
      if (isSummaryRequest(req)) {
        compacted = true;
        return stubTurn({ text: SUMMARY });
      }
      if (turn === 0) {
        return stubTurn({ text: "oriented" });
      }
      loopTurn++;
      if (!compacted && loopTurn === 1) {
        return stubTurn({
          text: "reading",
          calls: [{ name: "read_file", args: { path: "big.txt" } }],
          usage: { inputTokens: 9_000, outputTokens: 100 },
        });
      }
      return stubTurn({ text: "done" });
    });

    const out = await runGraph(db, "r2-a7", manifest, { mode: "build", projectRoot: root, stateDir, provider, profile });
    expect(out.status).toBe("succeeded");
    expect(compacted).toBe(true);

    const allPhase2Items = projectedTranscript(db, "r2-a7")
      .map((r) => loadTranscriptItem(db, r.blob_ref))
      .filter((i) => i.kind === "user_text" && i.text === "Phase 2: inspect big.txt");
    expect(allPhase2Items).toHaveLength(1);
    db.close();
  });
});
