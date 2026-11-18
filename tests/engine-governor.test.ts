import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import type { GovernorSettings } from "../src/context/governor.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO, type DialectProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn, type StubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-eng-gov-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  for (let i = 0; i < 40; i++) writeFileSync(join(root, `big${i}.txt`), `${i}`.padEnd(1_500, "x"));
  return { root, stateDir };
}

function loop(tier: "direct" | "auto" = "direct"): GraphManifestSpec {
  return {
    id: "gov-loop",
    version: "1.0.0",
    tier,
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
const kinds = (db: ReturnType<typeof openLog>, runId: string, kind: string) => readRun(db, runId).filter((e) => e.kind === kind);

describe("engine governor", () => {
  test("level 2 compacts before the next call and the run goes on from the summary", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    let summarized = false;
    const provider = createStubProvider((req, turn) => {
      if (isSummaryRequest(req)) {
        summarized = true;
        return stubTurn({ text: SUMMARY });
      }
      return summarized ? stubTurn({ text: "done" }) : read(turn);
    });
    const out = await runGraph(db, "gov-l2", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile: profile({ effectiveWindow: 20_000 }) });
    expect(out.status).toBe("succeeded");
    expect(kinds(db, "gov-l2", "governor.level").map((e) => JSON.parse(e.payload).level)).toEqual([2]);
    expect(kinds(db, "gov-l2", "governor.compacted")).toHaveLength(1);
    const si = provider.requests.findIndex(isSummaryRequest);
    const before = provider.requests[si - 1]!;
    const next = provider.requests[si + 1]!;
    const roles = msgs(next).map((m) => m.role);
    expect(roles.slice(0, 2)).toEqual(["system", "user"]);
    expect(String(msgs(next)[2]!.content)).toContain("## Goal");
    expect(String(msgs(next)[2]!.content)).toContain("This summary replaces events");
    expect(roles.slice(3)).toEqual(["assistant", "tool"]);
    expect(provider.requests[si]!.headers?.["x-opencode-session"]).toBe(before.headers?.["x-opencode-session"]);
    expect(next.headers?.["x-opencode-session"]).not.toBe(before.headers?.["x-opencode-session"]);
    expect(verifyProjections(db, "gov-l2").ok).toBe(true);
    db.close();
  });

  test("level 1 sends one reminder and compacts only after a turn with no tool call", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    let reminded = -1;
    let summarized = false;
    const provider = createStubProvider((req, turn) => {
      if (isSummaryRequest(req)) {
        summarized = true;
        return stubTurn({ text: SUMMARY });
      }
      if (summarized) return stubTurn({ text: "done" });
      if (reminded < 0 && msgs(req).some((m) => String(m.content ?? "").includes("models work less reliably"))) reminded = turn;
      if (reminded >= 0 && turn >= reminded + 2) return stubTurn({ text: "step finished", control: { stopReason: "continue" } });
      return read(turn);
    });
    const out = await runGraph(db, "gov-l1", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile: profile({ reminderTokens: 5_000 }) });
    expect(out.status).toBe("succeeded");
    expect(reminded).toBeGreaterThan(0);
    const si = provider.requests.findIndex(isSummaryRequest);
    expect(si).toBe(reminded + 3);
    const reminders = provider.requests[si - 1]!.body.messages as Msg[];
    expect(reminders.filter((m) => String(m.content ?? "").includes("models work less reliably"))).toHaveLength(1);
    expect(kinds(db, "gov-l1", "governor.level").map((e) => JSON.parse(e.payload).level)).toEqual([1]);
    db.close();
  });

  test("a summary that keeps failing pauses the run with context_overflow", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider((req, turn) => (isSummaryRequest(req) ? stubTurn({ text: "no sections" }) : read(turn)));
    const out = await runGraph(db, "gov-fail", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile: profile({ effectiveWindow: 20_000 }) });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("context_overflow");
    expect(kinds(db, "gov-fail", "governor.compaction_failed")).toHaveLength(1);
    db.close();
  });

  test("on the auto tier a failed summary fails the run", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider((req, turn) => (isSummaryRequest(req) ? stubTurn({ text: "no sections" }) : read(turn)));
    const out = await runGraph(db, "gov-auto", loop("auto"), { mode: "build", projectRoot: root, stateDir, provider, profile: profile({ effectiveWindow: 20_000 }) });
    expect(out.status).toBe("failed");
    expect(out.reason).toBe("context_overflow");
    db.close();
  });
});
