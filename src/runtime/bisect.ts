import type { ToolRegistry } from "../tools/registry.ts";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionBranches, inSpan } from "../core/session-branches.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import { testSuiteFingerprint } from "../core/verifier-record/fingerprint.ts";
import { check } from "../gateway/gateway.ts";
import { runRunCmd } from "../tools/run_cmd/exec.ts";
import { materializeTree, removeScratch, sweepStaleScratch } from "./bisect-scratch.ts";
import {
  type CheckpointRecord,
  parseCheckpointId,
  projectRootReal,
  queryCheckpoints,
  requireProjectCheckpoint,
  requireTree,
  sessionOfRun,
} from "./checkpoint-load.ts";
import type { CommandResult } from "./checkpoint-cmd.ts";
import { ttyConfirm } from "./land.ts";
import { stripGlobalFlags } from "./store-cmd.ts";

export interface BisectContext {
  db: Database;
  registry: ToolRegistry;
  stateDir: string;
  projectRoot: string;
  confirm?: (question: string) => Promise<boolean>;
}

const USAGE = "usage: cli.ts checkpoint bisect <good> <bad> [--yes] [--no-cache] [--timeout seconds] -- <command>";
const RESULTS_FILE = "bisect-results.json";
const RESULTS_CAP = 2000;

interface CachedResult {
  ok: boolean;
  exitCode: number | null;
  checkpointId: number;
  at: string;
}

function between(db: Database, good: CheckpointRecord, bad: CheckpointRecord): CheckpointRecord[] {
  const live = (c: CheckpointRecord) => c.treeRef !== null && !c.expired && c.trigger !== "PRE_RESTORE";
  if (good.runId === bad.runId) {
    return queryCheckpoints(db, "WHERE c.run_id = ? AND c.id >= ? AND c.id <= ? ORDER BY c.id ASC", [good.runId, good.id, bad.id]).filter(live);
  }
  const gs = sessionOfRun(db, good.runId);
  const bs = sessionOfRun(db, bad.runId);
  if (!gs || !bs || gs.sessionId !== bs.sessionId) throw new Error("good and bad must be in the same run or the same session");
  const on = (spans: ReturnType<typeof sessionBranches>[number]["spans"], c: CheckpointRecord) =>
    spans.some((s) => s.runId === c.runId && inSpan(c.seq, s));
  const branches = sessionBranches(db, gs.sessionId).sort((a, b) => Number(b.active) - Number(a.active));
  const branch = branches.find((b) => on(b.spans, good) && on(b.spans, bad));
  if (!branch) throw new Error("good and bad are not on one branch of the session");
  const runs = [...new Set(branch.spans.map((s) => s.runId))];
  const marks = runs.map(() => "?").join(",");
  return queryCheckpoints(db, `WHERE c.run_id IN (${marks}) AND c.id >= ? AND c.id <= ? ORDER BY c.id ASC`, [...runs, good.id, bad.id]).filter(
    (c) => live(c) && on(branch.spans, c),
  );
}

function distinctTrees(rows: CheckpointRecord[]): CheckpointRecord[] {
  const out: CheckpointRecord[] = [];
  for (const r of rows) if (out.length === 0 || out[out.length - 1]!.treeRef !== r.treeRef) out.push(r);
  return out;
}

function loadResults(path: string): Record<string, CachedResult> {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, CachedResult>) : {};
  } catch {
    return {};
  }
}

function saveResults(path: string, results: Record<string, CachedResult>): void {
  const entries = Object.entries(results);
  writeFileSync(path, JSON.stringify(Object.fromEntries(entries.slice(Math.max(0, entries.length - RESULTS_CAP)))));
}

function where(db: Database, c: CheckpointRecord) {
  const s = sessionOfRun(db, c.runId);
  return { checkpointId: c.id, runId: c.runId, ...(s ? { turn: s.turn } : {}), label: c.label, trigger: c.trigger };
}

function parseArgs(rawArgs: string[]): { good: number; bad: number; command: string; yes: boolean; noCache: boolean; timeout: number } {
  const dash = rawArgs.indexOf("--");
  if (dash === -1 || dash === rawArgs.length - 1) throw new Error(USAGE);
  const tail = rawArgs.slice(dash + 1);
  const command = tail.length === 1 ? tail[0]! : tail.map((t) => (/\s/.test(t) ? `"${t}"` : t)).join(" ");
  const head = stripGlobalFlags(rawArgs.slice(0, dash));
  const yes = head.includes("--yes");
  const noCache = head.includes("--no-cache");
  const ti = head.indexOf("--timeout");
  const timeout = ti === -1 ? 600 : Number(head[ti + 1]);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 3600) throw new Error(USAGE);
  const valueAt = ti === -1 ? -1 : ti + 1;
  const pos = head.filter((a, i) => a !== "--yes" && a !== "--no-cache" && i !== ti && i !== valueAt);
  if (pos.length !== 2) throw new Error(USAGE);
  return { good: parseCheckpointId(pos[0], USAGE), bad: parseCheckpointId(pos[1], USAGE), command, yes, noCache, timeout };
}

export async function runBisect(rawArgs: string[], ctx: BisectContext): Promise<CommandResult> {
  const a = parseArgs(rawArgs);
  const rootReal = projectRootReal(ctx.projectRoot);
  const good = requireProjectCheckpoint(ctx.db, ctx.stateDir, a.good, rootReal).c;
  const bad = requireProjectCheckpoint(ctx.db, ctx.stateDir, a.bad, rootReal).c;
  requireTree(good);
  requireTree(bad);
  if (good.id >= bad.id) throw new Error("the good checkpoint must come before the bad one");
  const list = distinctTrees(between(ctx.db, good, bad));
  if (list.length < 2) throw new Error("good and bad have the same files; nothing to search");
  if (list[0]?.treeRef !== good.treeRef || list[list.length - 1]?.treeRef !== bad.treeRef) {
    throw new Error("good or bad is not a searchable checkpoint (pre-restore or expired)");
  }

  const v = check("run_cmd", { command: a.command }, { mode: "build", projectRoot: ctx.projectRoot, stateDir: ctx.stateDir, registry: ctx.registry });
  if (v.verdict === "deny") throw new Error(`bisect refused: ${v.reason}`);
  if (v.verdict === "ask" && !a.yes) {
    if (!(await (ctx.confirm ?? ttyConfirm)(`Run "${a.command}" in up to ${list.length} scratch copies?`))) {
      throw new Error("bisect needs approval: confirm at the prompt or pass --yes");
    }
  }

  const parent = join(ctx.stateDir, "bisect");
  mkdirSync(parent, { recursive: true });
  const swept = sweepStaleScratch(parent);
  const resultsPath = join(ctx.stateDir, RESULTS_FILE);
  const results = loadResults(resultsPath);
  const notMaterialized = new Set<string>();
  const tested: { checkpointId: number; ok: boolean; exitCode: number | null; cached: boolean; timedOut?: true }[] = [];

  const test = async (c: CheckpointRecord): Promise<boolean> => {
    const fp = testSuiteFingerprint(ctx.stateDir, c.treeRef!).fingerprint;
    const key = createHash("sha256").update(`${c.treeRef}\0${fp}\0${a.command}`).digest("hex");
    const hit = a.noCache ? undefined : results[key];
    if (hit && typeof hit.ok === "boolean") {
      tested.push({ checkpointId: c.id, ok: hit.ok, exitCode: hit.exitCode, cached: true });
      return hit.ok;
    }
    const dir = join(parent, `${process.pid}-${Date.now()}-${c.id}`);
    const m = materializeTree(ctx.stateDir, c.treeRef!, dir, rootReal);
    let res;
    try {
      for (const p of m.notMaterialized) notMaterialized.add(p);
      res = await runRunCmd({ command: a.command, timeoutSeconds: a.timeout }, { projectRoot: dir, stateDir: ctx.stateDir, approvedBy: "cli-user" });
    } finally {
      removeScratch(dir, m.links);
    }
    const ok = res.exitCode === 0 && res.timedOut !== true && res.stalled !== true;
    tested.push({ checkpointId: c.id, ok, exitCode: res.exitCode, cached: false, ...(res.timedOut || res.stalled ? { timedOut: true as const } : {}) });
    if (!res.timedOut && !res.stalled) {
      delete results[key];
      results[key] = { ok, exitCode: res.exitCode, checkpointId: c.id, at: new Date().toISOString() };
    }
    return ok;
  };

  let lo = 0;
  let hi = list.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (await test(list[mid]!)) lo = mid;
    else hi = mid;
  }
  saveResults(resultsPath, results);
  return {
    exitCode: 0,
    output: {
      firstBad: where(ctx.db, list[hi]!),
      lastGood: where(ctx.db, list[lo]!),
      searched: list.length,
      tested,
      notMaterialized: [...notMaterialized].sort(),
      ...(swept.length > 0 ? { sweptStaleScratch: swept.length } : {}),
      notes: [
        `checkpoints ${good.id} and ${bad.id} were taken as good and bad without re-running them`,
        "dependency folders were linked into the scratch copy, not copied; the command could change them",
      ],
    },
  };
}
