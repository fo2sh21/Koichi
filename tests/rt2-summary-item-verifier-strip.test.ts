import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import type { HostVerifierFn } from "../src/graph/verifier.ts";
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
const msgs = (r: CompiledRequest) => r.body.messages as Msg[];
const isSummaryRequest = (r: CompiledRequest) => String(msgs(r).at(-1)?.content ?? "").includes("Stop working on the task");

describe("rt2: runCompaction strips ## Unresolved verifier errors from summary item in items", () => {
  test("second compaction after verifier passes does not send stale ## Unresolved verifier errors in any message of the summary request", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-r2-a5-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    for (let i = 0; i < 40; i++) writeFileSync(join(root, `big${i}.txt`), `${i}`.padEnd(1_500, "x"));

    const db = openLog(":memory:");
    const profile: DialectProfile = { ...OPENCODE_GO, passBack: "none", governor: { effectiveWindow: 20_000 } };
    const manifest: GraphManifestSpec = {
      id: "ver-pass-second-compact-item",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "ver-1",
      nodes: [
        { id: "ver-1", kind: "verify", verifier: { verifierKind: "host_hook", hookName: "check", targetNodeId: "t1" } },
        { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 25, terminationCondition: { op: "eq", path: "done1", value: true } },
        { id: "loop-2", kind: "loop", declaredEffectClass: "read", maxIterations: 25, terminationCondition: { op: "eq", path: "done2", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "ver-1", to: "loop-1", when: "fail", isRepairEdge: true, maxRepairRounds: 2 },
        { from: "loop-1", to: "ver-1" },
        { from: "ver-1", to: "loop-2", when: "pass" },
        { from: "loop-2", to: "stop-1" },
      ],
    };

    let hookCalls = 0;
    const verifierHooks = new Map<string, HostVerifierFn>([
      [
        "check",
        async () => {
          hookCalls += 1;
          return hookCalls === 1 ? { passed: false, detail: "lint failed on a.ts" } : { passed: true };
        },
      ],
    ]);

    let summaryCount = 0;
    let fileIdx = 0;
    let secondSummaryReqMessages: Msg[] = [];
    const provider = createStubProvider((req) => {
      if (isSummaryRequest(req)) {
        summaryCount += 1;
        if (summaryCount === 2) {
          secondSummaryReqMessages = msgs(req);
        }
        return stubTurn({ text: SUMMARY });
      }
      if (summaryCount === 0) return stubTurn({ text: "reading", calls: [{ name: "read_file", args: { path: `big${fileIdx++}.txt` } }] });
      if (summaryCount === 1 && hookCalls === 1) return stubTurn({ text: "fixed" });
      if (summaryCount === 1 && hookCalls >= 2) return stubTurn({ text: "reading", calls: [{ name: "read_file", args: { path: `big${fileIdx++}.txt` } }] });
      return stubTurn({ text: "all done" });
    });

    const out = await runGraph(db, "r2-a5", manifest, { mode: "build", projectRoot: root, stateDir, provider, profile, verifierHooks });
    expect(out.status).toBe("succeeded");
    expect(summaryCount).toBe(2);

    for (const m of secondSummaryReqMessages) {
      expect(String(m.content ?? "")).not.toContain("## Unresolved verifier errors");
      expect(String(m.content ?? "")).not.toContain("lint failed on a.ts");
    }
    db.close();
  });
});
