import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { REWRITE_KINDS } from "../src/core/transcript.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import type { GovernorSettings } from "../src/context/governor.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO, type DialectProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn, type StubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";
import { auditRun } from "../src/runtime/cli.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(big: boolean): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-audit-rw-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  if (big) {
    for (let i = 0; i < 40; i++) writeFileSync(join(root, `big${i}.txt`), `${i}`.padEnd(1_500, "x"));
  } else {
    writeFileSync(join(root, "a.txt"), "alpha");
  }
  return { root, stateDir };
}

function loop(): GraphManifestSpec {
  return {
    id: "gov-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 40, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

const profile = (governor: GovernorSettings): DialectProfile => ({ ...OPENCODE_GO, passBack: "none", governor });
const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\n${s} notes`).join("\n");
type Msg = { role: string; content?: unknown; tool_calls?: unknown[] };
const msgs = (r: CompiledRequest) => r.body.messages as Msg[];
const isSummaryRequest = (r: CompiledRequest) => String(msgs(r).at(-1)?.content ?? "").includes("Stop working on the task");
const read = (turn: number): StubTurn => stubTurn({ text: "reading", calls: [{ name: "read_file", args: { path: `big${turn}.txt` } }] });
const rewriteKinds = (db: ReturnType<typeof openLog>, runId: string): string[] =>
  readRun(db, runId)
    .filter((e) => e.kind === "transcript.rewrite")
    .map((e) => {
      try {
        return String((JSON.parse(e.payload) as { kind?: unknown }).kind);
      } catch {
        return "parse-fail";
      }
    });

describe("audit rewrites", () => {
  test("a run with no rewrites reports empty counts", async () => {
    const { root, stateDir } = scratch(false);
    const db = openLog(":memory:");
    const out = await runGraph(db, "audit-plain", loop(), { mode: "build", projectRoot: root, stateDir, provider: createStubProvider([stubTurn({ text: "done" })]) });
    expect(out.status).toBe("succeeded");
    const report = auditRun(db, "audit-plain", stateDir, defaultRegistry());
    expect(report.rewrites).toEqual({});
    expect(report.compactions).toEqual({ ok: 0, failed: 0 });
    expect(verifyProjections(db, "audit-plain").ok).toBe(true);
    db.close();
  });

  test("a governor compaction is counted with mask when present", async () => {
    const { root, stateDir } = scratch(true);
    const db = openLog(":memory:");
    let summarized = false;
    const provider = createStubProvider((req, turn) => {
      if (isSummaryRequest(req)) {
        summarized = true;
        return stubTurn({ text: SUMMARY });
      }
      return summarized ? stubTurn({ text: "done" }) : read(turn);
    });
    const out = await runGraph(db, "audit-gov", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile: profile({ effectiveWindow: 20_000 }) });
    expect(out.status).toBe("succeeded");
    const report = auditRun(db, "audit-gov", stateDir, defaultRegistry());
    expect(report.rewrites["compaction"]).toBe(1);
    expect(report.compactions).toEqual({ ok: 1, failed: 0 });
    const actualMask = rewriteKinds(db, "audit-gov").filter((k) => k === "mask").length;
    if (actualMask > 0) {
      expect(report.rewrites["mask"]).toBe(actualMask);
    } else {
      expect(report.rewrites["mask"]).toBeUndefined();
    }
    const order = Object.keys(report.rewrites);
    const expected = (REWRITE_KINDS as readonly string[]).filter((k) => report.rewrites[k] !== undefined);
    expect(order.filter((k) => k !== "unknown")).toEqual(expected);
    expect(verifyProjections(db, "audit-gov").ok).toBe(true);
    db.close();
  });

  test("a bogus rewrite kind counts as unknown with a finding", async () => {
    const { root, stateDir } = scratch(true);
    const db = openLog(":memory:");
    const failing = createStubProvider((req, turn) => (isSummaryRequest(req) ? stubTurn({ text: "no sections" }) : read(turn)));
    const out = await runGraph(db, "audit-unknown", loop(), { mode: "build", projectRoot: root, stateDir, provider: failing, profile: profile({ effectiveWindow: 20_000 }) });
    expect(out.status).toBe("paused");
    const ev = appendEvent(db, "audit-unknown", "transcript.rewrite", { kind: "bogus", reason: "probe", supersedes: [], items: [] }, { actor: "kernel" });
    expect(verifyProjections(db, "audit-unknown").ok).toBe(true);
    const report = auditRun(db, "audit-unknown", stateDir, defaultRegistry());
    expect(report.rewrites["unknown"]).toBe(1);
    expect(report.findings).toContain(`transcript.rewrite at seq=${ev.seq} has unknown kind`);
    expect(report.ok).toBe(true);
    db.close();
  });
});
