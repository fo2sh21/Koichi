import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendEvent,
  budgetStatus,
  budgetWindowStatus,
  getRollbackIntervals,
  isSeqRolledBack,
  openLog,
  readRun,
  startRun,
  type BudgetPolicyOptions,
  type BudgetWindowState,
  type LogEvent,
} from "../src/core/event-log.ts";
import { rebuildRunProjections, verifyProjections } from "../src/core/projections.ts";
import type { SqlDb as Database } from "../src/core/sqlite.ts";
import { getAlwaysAllow, getPinnedConstraints, getTouchedTargetHashes, type ConstraintSpec } from "../src/gateway/gateway.ts";
import { auditRun } from "../src/runtime/cli.ts";
import { GOLDEN, seedProject } from "./golden/scenarios.ts";
import { z } from "zod";
import { runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { deriveValidate, type ToolDef } from "../src/tools/contracts.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "lma-proj-")));
  dirs.push(d);
  return d;
}

// The old scan implementations, verbatim: the projections must answer exactly as these did.
function scanAlwaysAllow(events: LogEvent[]): boolean {
  let enabled = false;
  for (const e of events) {
    if (e.kind === "policy.always_allow_changed" && (e.actor === "user" || e.actor === "kernel")) {
      try {
        const parsed = JSON.parse(e.payload) as { enabled?: unknown };
        if (typeof parsed.enabled === "boolean") enabled = parsed.enabled;
      } catch {}
    }
  }
  return enabled;
}

function scanConstraints(events: LogEvent[]): ConstraintSpec[] {
  const byId = new Map<string, ConstraintSpec>();
  for (const e of events) {
    if (e.kind === "constraint.pinned" && e.actor === "kernel") {
      try {
        const parsed = JSON.parse(e.payload) as { constraint?: ConstraintSpec };
        if (parsed.constraint && typeof parsed.constraint.id === "string") byId.set(parsed.constraint.id, parsed.constraint);
      } catch {}
    }
  }
  return Array.from(byId.values());
}

function scanTouched(events: LogEvent[]): Set<string> {
  const intervals = getRollbackIntervals(events);
  const hashes = new Set<string>();
  for (const e of events) {
    if (e.kind === "tool.result" && !isSeqRolledBack(e.seq, intervals)) {
      try {
        const p = JSON.parse(e.payload) as { ok?: boolean; targetHash?: string; tool?: string };
        if (p.ok === true && typeof p.targetHash === "string" && p.tool !== "read_file") hashes.add(p.targetHash);
      } catch {}
    }
  }
  return hashes;
}

function scanBudgetWindow(db: Database, runId: string, policy: BudgetPolicyOptions = {}): BudgetWindowState {
  const base = budgetStatus(db, runId);
  const events = readRun(db, runId).filter((e) => ["budget.reset", "budget.watch", "model.turn"].includes(e.kind));
  let baseSteps = 0;
  let baseTokens = 0;
  let baseCostUsd = 0;
  let windowStepsMax: number | null = base.stepsMax;
  let windowTokensMax = base.tokensMax;
  let windowCostMax = base.costMax;
  let notifyOnly = policy.notifyOnly ?? false;
  let lastResetSeq = -1;
  let watchSeqInWindow = -1;
  let modelTurnsSinceWatch = 0;
  for (const e of events) {
    if (e.kind === "budget.reset") {
      lastResetSeq = e.seq;
      watchSeqInWindow = -1;
      modelTurnsSinceWatch = 0;
      try {
        const p = JSON.parse(e.payload) as {
          baseSteps?: number;
          baseTokens?: number;
          baseCostUsd?: number;
          windowMaxSteps?: number | null;
          windowMaxTokens?: number | null;
          windowMaxCostUsd?: number | null;
          notifyOnly?: boolean;
        };
        if (typeof p.baseSteps === "number") baseSteps = p.baseSteps;
        if (typeof p.baseTokens === "number") baseTokens = p.baseTokens;
        if (typeof p.baseCostUsd === "number") baseCostUsd = p.baseCostUsd;
        if (p.windowMaxSteps !== undefined) windowStepsMax = p.windowMaxSteps;
        if (p.windowMaxTokens !== undefined) windowTokensMax = p.windowMaxTokens;
        if (p.windowMaxCostUsd !== undefined) windowCostMax = p.windowMaxCostUsd;
        if (typeof p.notifyOnly === "boolean") notifyOnly = p.notifyOnly;
      } catch {}
    } else if (e.kind === "budget.watch" && e.seq > lastResetSeq) {
      if (watchSeqInWindow < 0) {
        watchSeqInWindow = e.seq;
        modelTurnsSinceWatch = 0;
      }
    } else if (e.kind === "model.turn" && e.actor === "model" && watchSeqInWindow >= 0 && e.seq > watchSeqInWindow) {
      modelTurnsSinceWatch++;
    }
  }
  const windowStepsUsed = Math.max(0, base.stepsUsed - baseSteps);
  const windowTokensUsed = Math.max(0, base.tokensUsed - baseTokens);
  const windowCostUsed = Math.max(0, base.costUsed - baseCostUsd);
  const reasons: string[] = [];
  const zeroCapBlocked =
    (windowStepsMax !== null && windowStepsMax <= 0) ||
    (windowTokensMax !== null && windowTokensMax <= 0) ||
    (windowCostMax !== null && windowCostMax <= 0);
  if (windowStepsMax !== null) {
    if (windowStepsMax <= 0) reasons.push(`zero_cap:steps (${windowStepsMax})`);
    else if (windowStepsUsed >= windowStepsMax) reasons.push(`steps ${windowStepsUsed}/${windowStepsMax}`);
  }
  if (windowTokensMax !== null) {
    if (windowTokensMax <= 0) reasons.push(`zero_cap:tokens (${windowTokensMax})`);
    else if (windowTokensUsed >= windowTokensMax) reasons.push(`tokens ${windowTokensUsed}/${windowTokensMax}`);
  }
  if (windowCostMax !== null) {
    if (windowCostMax <= 0) reasons.push(`zero_cap:estimated_cost (${windowCostMax})`);
    else if (windowCostUsed >= windowCostMax) reasons.push(`estimated_cost ${windowCostUsed}/${windowCostMax}`);
  }
  const stepWatchThreshold = windowStepsMax !== null && windowStepsMax > 0 ? Math.ceil(0.8 * windowStepsMax) : null;
  const tokenWatchThreshold = windowTokensMax !== null && windowTokensMax > 0 ? Math.ceil(0.8 * windowTokensMax) : null;
  const costWatchThreshold = windowCostMax !== null && windowCostMax > 0 ? 0.8 * windowCostMax : null;
  const hardWindowReached = reasons.length > 0;
  const watchAlreadyEmitted = watchSeqInWindow >= 0;
  const watchReached =
    !zeroCapBlocked &&
    (!hardWindowReached || watchAlreadyEmitted) &&
    ((stepWatchThreshold !== null && windowStepsUsed >= stepWatchThreshold) ||
      (tokenWatchThreshold !== null && windowTokensUsed >= tokenWatchThreshold) ||
      (costWatchThreshold !== null && windowCostUsed >= costWatchThreshold));
  const wrapUpTurnUsed = watchAlreadyEmitted && modelTurnsSinceWatch >= 1;
  const shouldPause = !notifyOnly && (zeroCapBlocked || hardWindowReached || wrapUpTurnUsed);
  return {
    stepsUsed: base.stepsUsed,
    stepsMax: base.stepsMax,
    windowStepsUsed,
    windowStepsMax,
    tokensUsed: base.tokensUsed,
    tokensMax: base.tokensMax,
    windowTokensUsed,
    windowTokensMax,
    costUsed: base.costUsed,
    estimatedCostUsd: base.estimatedCostUsd,
    costMax: base.costMax,
    windowCostUsed,
    windowCostMax,
    notifyOnly,
    zeroCapBlocked,
    watchReached,
    watchAlreadyEmitted,
    wrapUpTurnUsed,
    shouldPause,
    exceeded: hardWindowReached || wrapUpTurnUsed,
    reasons: reasons.length > 0 ? reasons : wrapUpTurnUsed ? [`wrap_up_completed ${windowStepsUsed}${windowStepsMax !== null ? `/${windowStepsMax}` : ""}`] : [],
  };
}

function expectProjectionsMatchScans(db: Database, runId: string): void {
  const events = readRun(db, runId);
  expect(getAlwaysAllow(db, runId)).toBe(scanAlwaysAllow(events));
  expect(getPinnedConstraints(db, runId)).toEqual(scanConstraints(events));
  expect([...getTouchedTargetHashes(db, runId)]).toEqual([...scanTouched(events)]);
  for (const policy of [{}, { notifyOnly: true }, { notifyOnly: false }]) {
    expect(budgetWindowStatus(db, runId, policy)).toEqual(scanBudgetWindow(db, runId, policy));
  }
  expect(verifyProjections(db, runId)).toEqual({ ok: true, diffs: [] });
}

describe("projections answer exactly as the old scans (every golden scenario)", () => {
  for (const sc of GOLDEN) {
    test(sc.name, async () => {
      const dir = tmp();
      const root = join(dir, "proj");
      const stateDir = join(dir, "state");
      seedProject(root);
      mkdirSync(stateDir, { recursive: true });
      const db = openLog(join(dir, "runs.db"));
      try {
        const res = await sc.run({ db, root, stateDir });
        for (const runId of Object.keys(res.runs)) expectProjectionsMatchScans(db, runId);
      } finally {
        db.close();
      }
    });
  }
});

describe("schema v2 migration", () => {
  const fixtureDir = join(import.meta.dir, "fixtures", "pre-m0");

  test("every pre-M0 (v1) fixture DB migrates on open and backfills its projections", () => {
    for (const name of readdirSync(fixtureDir)) {
      const copy = tmp();
      cpSync(join(fixtureDir, name), copy, { recursive: true });
      const db = openLog(join(copy, "runs.db"));
      try {
        const versions = (db.query("SELECT version FROM schema_version ORDER BY version").all() as { version: number }[]).map(
          (r) => r.version,
        );
        expect(versions).toEqual([1, 2, 3, 4, 5, 6]);
        const runs = db.query("SELECT id FROM runs").all() as { id: string }[];
        expect(runs.length).toBeGreaterThan(0);
        for (const r of runs) expectProjectionsMatchScans(db, r.id);
        const constraintRows = db.query("SELECT COUNT(*) AS n FROM proj_constraints").get() as { n: number };
        const pinnedEvents = db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'constraint.pinned'").get() as { n: number };
        expect(pinnedEvents.n === 0 || constraintRows.n > 0).toBe(true);
      } finally {
        db.close();
      }
    }
  });

  test("a fresh DB records v1 then v2 and has the events(kind, id) index", () => {
    const db = openLog(":memory:");
    const versions = (db.query("SELECT version FROM schema_version ORDER BY version").all() as { version: number }[]).map((r) => r.version);
    expect(versions).toEqual([1, 2, 3, 4, 5, 6]);
    const idx = db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_events_kind_id'").get();
    expect(idx).not.toBeNull();
    db.close();
  });

  test("reopening a v2 DB does not migrate again", () => {
    const path = join(tmp(), "runs.db");
    openLog(path).close();
    const db = openLog(path);
    const n = db.query("SELECT COUNT(*) AS n FROM schema_version").get() as { n: number };
    expect(n.n).toBe(6);
    db.close();
  });
});

describe("projection maintenance", () => {
  test("rolled-back writes leave the touched set; the preserved pre-restore seq stays", () => {
    const db = openLog(":memory:");
    startRun(db, "rb");
    const w = (hash: string) =>
      appendEvent(db, "rb", "tool.result", { tool: "write_file", effectClass: "file_write", ok: true, targetHash: hash }, { actor: "tool" });
    const a = w("h-a");
    const pre = w("h-pre");
    w("h-b");
    expect([...getTouchedTargetHashes(db, "rb")]).toEqual(["h-a", "h-pre", "h-b"]);
    appendEvent(db, "rb", "rollback.completed", { rolledBackAfterSeq: a.seq, preRestoreEventSeq: pre.seq }, { actor: "kernel" });
    expect([...getTouchedTargetHashes(db, "rb")]).toEqual(["h-a", "h-pre"]);
    w("h-c");
    expect([...getTouchedTargetHashes(db, "rb")]).toEqual(["h-a", "h-pre", "h-c"]);
    expectProjectionsMatchScans(db, "rb");
    db.close();
  });

  test("#15b: touched keys on effectClass; events without it fall back to the tool name", () => {
    const db = openLog(":memory:");
    startRun(db, "fx");
    const r = (payload: Record<string, unknown>) => appendEvent(db, "fx", "tool.result", { ok: true, ...payload }, { actor: "tool" });
    r({ tool: "grep_read", effectClass: "read", targetHash: "h-read-class" });
    r({ tool: "custom_write", targetHash: "h-legacy-write" });
    r({ tool: "read_file", targetHash: "h-legacy-read" });
    r({ tool: "git_commit", effectClass: "git_commit", targetHash: "h-commit" });
    expect([...getTouchedTargetHashes(db, "fx")]).toEqual(["h-legacy-write", "h-commit"]);
    db.close();
  });

  test("#15b end to end: a write-tier tool with no declared effectClass lands in the touched set", async () => {
    const root = join(tmp(), "proj");
    mkdirSync(root);
    const schema = z.strictObject({ path: z.string().min(1) });
    const noteWrite: ToolDef = {
      name: "note_write",
      description: "Write a note.",
      inputSchema: schema,
      schemaVersion: 1,
      tier: "write",
      validate: deriveValidate(schema, () => null),
      resolve: (_a, projectRoot) => ({ abs: join(projectRoot, "n.txt"), size: 0, exists: false }),
      run: () => ({ ok: true }),
    };
    const registry = createRegistry([readFileTool, writeFileTool, noteWrite]);
    const db = openLog(":memory:");
    try {
      await runGraph(db, "note", buildDirectGraph({ id: "note", tool: "note_write", args: { path: "n.txt" } }), {
        mode: "build",
        projectRoot: root,
        registry,
        approvePlan: true,
      });
      const result = readRun(db, "note").find((e) => e.kind === "tool.result")!;
      expect(JSON.parse(result.payload).effectClass).toBe("file_write");
      expect(getTouchedTargetHashes(db, "note").size).toBe(1);
      expectProjectionsMatchScans(db, "note");
    } finally {
      db.close();
    }
  });

  test("constraints keep first-pin order and last-write-wins content", () => {
    const db = openLog(":memory:");
    startRun(db, "c");
    const pin = (c: ConstraintSpec) => appendEvent(db, "c", "constraint.pinned", { constraint: c }, { actor: "kernel" });
    pin({ id: "a", maxFiles: 5 });
    pin({ id: "b", noDestructive: true });
    pin({ id: "a", maxFiles: 2 });
    expect(getPinnedConstraints(db, "c")).toEqual([{ id: "a", maxFiles: 2 }, { id: "b", noDestructive: true }]);
    expectProjectionsMatchScans(db, "c");
    db.close();
  });

  test("budget window: only model-actor turns after the watch count; a reset clears the watch", () => {
    const db = openLog(":memory:");
    startRun(db, "bw", { maxSteps: 10 });
    appendEvent(db, "bw", "budget.watch", {}, { actor: "kernel" });
    appendEvent(db, "bw", "model.turn", {}, { actor: "kernel" });
    expect(budgetWindowStatus(db, "bw").wrapUpTurnUsed).toBe(false);
    expectProjectionsMatchScans(db, "bw");
    appendEvent(db, "bw", "model.turn", {}, { actor: "model", tokensIn: 3 });
    expect(budgetWindowStatus(db, "bw").wrapUpTurnUsed).toBe(true);
    appendEvent(db, "bw", "budget.reset", { baseSteps: 1, baseTokens: 3, windowMaxSteps: 4, windowMaxTokens: null, notifyOnly: true }, { actor: "kernel" });
    const after = budgetWindowStatus(db, "bw");
    expect(after.wrapUpTurnUsed).toBe(false);
    expect(after.windowStepsMax).toBe(4);
    expect(after.notifyOnly).toBe(true);
    expectProjectionsMatchScans(db, "bw");
    db.close();
  });

  test("a projection failure fails the event write (no log/projection split)", () => {
    const db = openLog(":memory:");
    startRun(db, "atomic");
    const before = readRun(db, "atomic").length;
    db.exec("DROP TABLE proj_policy");
    expect(() => appendEvent(db, "atomic", "policy.always_allow_changed", { enabled: true }, { actor: "user" })).toThrow();
    expect(readRun(db, "atomic").length).toBe(before);
    db.close();
  });

  test("verifyProjections flags drift, the audit reports it, and rebuild repairs it", () => {
    const dir = tmp();
    const db = openLog(join(dir, "runs.db"));
    startRun(db, "drift");
    appendEvent(db, "drift", "policy.always_allow_changed", { enabled: true }, { actor: "user" });
    db.exec("UPDATE proj_policy SET always_allow = 0 WHERE run_id = 'drift'");
    const v = verifyProjections(db, "drift");
    expect(v.ok).toBe(false);
    expect(v.diffs[0]).toContain("proj_policy");
    expect(getAlwaysAllow(db, "drift")).toBe(false);
    const audit = auditRun(db, "drift", join(dir, "state"), defaultRegistry());
    expect(audit.projectionsMatchRebuild).toBe(false);
    expect(audit.ok).toBe(false);
    rebuildRunProjections(db, "drift");
    expect(verifyProjections(db, "drift").ok).toBe(true);
    expect(getAlwaysAllow(db, "drift")).toBe(true);
    db.close();
  });
});
