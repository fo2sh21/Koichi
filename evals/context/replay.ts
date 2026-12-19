import { Database } from "bun:sqlite";
import { appendFileSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { chainHistory } from "../../src/context/fold/chain.ts";
import { unscrubHomeDir } from "../../src/core/checkpoint-multipath.ts";
import { connectDaemon } from "../../src/runtime/daemon-connect.ts";
import { withTempConfig } from "../graph/arms.ts";
import { realRun, type RunOut } from "../graph/repos.ts";
import { loadRecallValues, consumedAt, scoreRecall, toolCallsFromDb } from "../graph/recall-grade.ts";
import { loadTaskDir, resolveTestCmd, taskDirFor, type RecallSpec } from "../graph/tasks.ts";
import { buildReplayWorkspace, removeWorkspace } from "./replay-workspace.ts";
import { turnReports } from "./turn-reports.ts";
import { armSetup, parseArms, replayArmConfig, type ReplayArm } from "./replay-arms.ts";

export type { ReplayArm };

const HARNESS = join(import.meta.dir, "..", "..");
const CONTINUE = "Continue the task from where you left off.";
const TURN_TIMEOUT_MS = 90 * 60_000;

interface ForkPoint {
  sessionId: string;
  projectRoot: string;
  checkpointId: number;
  checkpointSeq: number;
  treeRef: string;
  baseTreeRef: string;
}

export function forkPoint(db: Database, turnRunId: string, recall?: RecallSpec): ForkPoint {
  const sessionId = turnRunId.replace(/-t\d+$/, "");
  const created = db.query("SELECT payload FROM events WHERE run_id = ? AND kind = 'session.created'").get(sessionId) as { payload: string };
  const projectRoot = unscrubHomeDir((JSON.parse(created.payload) as { projectRoot: string }).projectRoot);
  const rewrite = (db.query("SELECT min(seq) s FROM events WHERE run_id = ? AND kind = 'transcript.rewrite'").get(turnRunId) as { s: number | null }).s;
  if (rewrite === null) throw new Error(`${turnRunId} never compacted`);
  const after = recall && recall.consume.length > 0 ? consumedAt(recall.consume, toolCallsFromDb(db, [turnRunId])) : -1;
  if (after === null) throw new Error(`${turnRunId} never consumed the context-only inputs`);
  if (after >= rewrite) throw new Error(`${turnRunId} consumed the context-only inputs only after the first compaction`);
  const c = db
    .query("SELECT c.id, e.seq, e.payload FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.run_id = ? AND e.seq < ? ORDER BY e.seq DESC LIMIT 1")
    .get(turnRunId, rewrite) as { id: number; seq: number; payload: string };
  if (c.seq <= after) throw new Error(`${turnRunId} has no checkpoint between consumption (seq ${after}) and the first compaction`);
  const treeRef = (JSON.parse(c.payload) as { treeRef?: string }).treeRef;
  if (!treeRef) throw new Error(`checkpoint ${c.id} has no treeRef`);
  const first = db
    .query("SELECT e.payload FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.run_id = ? ORDER BY e.seq LIMIT 1")
    .get(turnRunId) as { payload: string };
  const baseTreeRef = (JSON.parse(first.payload) as { treeRef: string }).treeRef;
  return { sessionId, projectRoot, checkpointId: c.id, checkpointSeq: c.seq, treeRef, baseTreeRef };
}

interface TurnEnd {
  status: string;
  answer: string;
  asks: number;
}

async function continueFork(stateDir: string, fp: ForkPoint): Promise<{ forkSessionId: string; end: TurnEnd }> {
  let child: { kill: () => void } | null = null;
  const client = await connectDaemon(stateDir, true, undefined, (c) => {
    child = c;
  });
  try {
    const forked = await client.request<{ session: { sessionId: string } }>("sessions.fork", {
      sessionId: fp.sessionId,
      checkpointId: String(fp.checkpointId),
      mode: "conversation",
    });
    const sessionId = forked.session.sessionId;
    const model = process.env["REPLAY_MODEL"];
    if (model) await client.request("sessions.setModel", { sessionId, model });
    await client.request("sessions.subscribe", { sessionId });
    const prompted = await client.request<{ disposition: string; turnId?: string }>("prompt", { sessionId, text: CONTINUE });
    if (prompted.disposition !== "started" || typeof prompted.turnId !== "string") throw new Error(`prompt not started: ${prompted.disposition}`);
    const end: TurnEnd = { status: "closed", answer: "", asks: 0 };
    const timer = setTimeout(() => void client.request("turn.interrupt", { sessionId }).catch(() => undefined), TURN_TIMEOUT_MS);
    try {
      for await (const n of client.notifications()) {
        if (n.method !== "event") continue;
        const p = n.params as { sessionId?: unknown; item?: Record<string, unknown> | null };
        const item = p.item;
        if (p.sessionId !== sessionId || !item || item["turnId"] !== prompted.turnId) continue;
        if (item["type"] === "assistant_message" && typeof item["text"] === "string") end.answer = item["text"];
        if (item["type"] === "ask.opened") {
          end.asks++;
          end.status = "ask";
          break;
        }
        if (item["type"] === "turn.ended") {
          end.status = String(item["status"]);
          break;
        }
      }
    } finally {
      clearTimeout(timer);
    }
    return { forkSessionId: sessionId, end };
  } finally {
    await client.close().catch(() => undefined);
    (child as { kill: () => void } | null)?.kill();
  }
}

export function turnMetrics(stateDir: string, forkSessionId: string) {
  const db = new Database(join(stateDir, "harness.db"), { readonly: true });
  try {
    const started = db.query("SELECT payload FROM events WHERE run_id = ? AND kind = 'session.turn_started'").get(forkSessionId) as { payload: string } | null;
    const runId = started ? (JSON.parse(started.payload) as { runId: string }).runId : `${forkSessionId}-t1`;
    const one = (sql: string): number => ((db.query(sql).get(runId) as { n: number | null }).n ?? 0);
    const turns = db.query("SELECT tokens_in, payload FROM events WHERE run_id = ? AND kind = 'model.turn'").all(runId) as { tokens_in: number | null; payload: string }[];
    const resps = db.query("SELECT tokens_in, cost_usd, payload FROM events WHERE run_id = ? AND kind = 'model.response'").all(runId) as { tokens_in: number | null; cost_usd: number | null; payload: string }[];
    const summaries = resps.filter((r) => typeof (JSON.parse(r.payload) as { purpose?: unknown }).purpose === "string");
    const summaryCalls = summaries.length;
    const summaryTokensIn = summaries.reduce((s, r) => s + (r.tokens_in ?? (JSON.parse(r.payload) as { usage?: { inputTokens?: number } }).usage?.inputTokens ?? 0), 0);
    const summaryCostUsd = summaries.reduce((s, r) => s + (r.cost_usd ?? 0), 0);
    const turnTokensIn = turns.reduce((s, t) => s + (t.tokens_in ?? 0), 0);
    const turnCostUsd = turns.reduce((s, t) => s + ((JSON.parse(t.payload) as { estimatedCostUsd?: number }).estimatedCostUsd ?? 0), 0);
    return {
      runId,
      modelCalls: turns.length + summaryCalls,
      summaryCalls,
      toolCalls: one("SELECT count(*) n FROM events WHERE run_id = ? AND kind = 'tool.result'"),
      tokensIn: turnTokensIn + summaryTokensIn,
      summaryTokensIn,
      peakTokensIn: turns.reduce((m, t) => Math.max(m, t.tokens_in ?? 0), 0),
      costUsd: turnCostUsd + summaryCostUsd,
      compactions: one("SELECT count(*) n FROM events WHERE run_id = ? AND kind = 'governor.compacted'"),
      nudges: one("SELECT count(*) n FROM events WHERE run_id = ? AND kind = 'turn.open_todos_nudge'"),
      handoverItems: one("SELECT count(*) n FROM events WHERE run_id = ? AND kind = 'session.handover'"),
      historyCalls: one("SELECT count(*) n FROM events WHERE run_id = ? AND kind = 'tool.result' AND json_valid(payload) AND json_extract(payload, '$.tool') IN ('history_find','history_expand','context_list','context_expand','context_fold','context_file')"),
      ...rereads(db, runId),
    };
  } finally {
    db.close();
  }
}

export function replaySuccess(answerOk: boolean, testsOk: boolean, status: string): boolean {
  return answerOk && testsOk && status !== "ask" && status !== "failed";
}

export async function runTaskTests(
  cmd: string[],
  dir: string,
  timeoutMs: number,
  run: (argv: string[], cwd: string, timeoutMs?: number) => Promise<RunOut> = realRun,
): Promise<{ testsOk: boolean; testTail: string; testsError?: true }> {
  try {
    const t = await run(resolveTestCmd(cmd, dir), dir, timeoutMs);
    const testsOk = t.exitCode === 0;
    return { testsOk, testTail: testsOk ? "" : (t.stdout + t.stderr).trim().slice(-600) };
  } catch (e) {
    return { testsOk: false, testTail: `test run failed to start: ${e instanceof Error ? e.message : e}`, testsError: true };
  }
}

function rereads(db: Database, runId: string): { readsAfterFold: number; rereadsAfterFold: number } {
  const h = chainHistory(db, runId);
  const fold = h.events.find((e) => e.kind === "governor.compacted");
  if (!fold) return { readsAfterFold: 0, rereadsAfterFold: 0 };
  const norm = (p: string) => p.replaceAll("\\", "/").toLowerCase();
  const reads = h.entries
    .filter((e): e is Extract<typeof e, { kind: "read" }> => e.kind === "read")
    .map((e) => ({ seq: e.seq, path: e.path }));
  const proposals = new Map<number, { tool?: string; args: Record<string, unknown> }>();
  for (const e of h.events) {
    if (e.kind !== "tool.proposed" && e.kind !== "tool.result") continue;
    let p: Record<string, unknown>;
    try {
      p = JSON.parse(e.payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (e.kind === "tool.proposed") {
      const args = typeof p["args"] === "object" && p["args"] !== null ? (p["args"] as Record<string, unknown>) : {};
      proposals.set(e.id, { tool: typeof p["tool"] === "string" ? p["tool"] : undefined, args });
      continue;
    }
    const prop = typeof p["proposalId"] === "number" ? proposals.get(p["proposalId"]) : undefined;
    const tool = typeof p["tool"] === "string" ? p["tool"] : prop?.tool;
    if (tool !== "read_symbol" || p["error"] !== undefined || p["ok"] === false) continue;
    const handle = prop?.args["handle"];
    if (typeof handle !== "string") continue;
    const path = handle.split("#")[0];
    if (path) reads.push({ seq: e.seq, path });
  }
  const before = new Set(reads.filter((r) => r.seq < fold.seq).map((r) => norm(r.path)));
  const after = reads.filter((r) => r.seq > fold.seq);
  return { readsAfterFold: after.length, rereadsAfterFold: after.filter((r) => before.has(norm(r.path))).length };
}

export async function replayOnce(o: { sourceState: string; turnRunId: string; arm: ReplayArm; rep: number; workDir: string; repo: string; taskId: string }) {
  const tag = `${o.turnRunId}-${o.arm}-${o.rep}`;
  const stateDir = join(o.workDir, tag, "state");
  mkdirSync(join(o.workDir, tag), { recursive: true });
  cpSync(o.sourceState, stateDir, { recursive: true, filter: (src) => !/[\\/]locks([\\/]|$)/.test(src) });
  const taskDir = taskDirFor(join(HARNESS, "evals", "graph"), { repo: o.repo, id: o.taskId });
  const recall = loadTaskDir(taskDir).recall;
  const src = new Database(join(stateDir, "harness.db"), { readonly: true });
  const fp = forkPoint(src, o.turnRunId, recall);
  src.close();
  const ws = await buildReplayWorkspace(o.repo, o.taskId, fp.projectRoot, stateDir, fp.treeRef, fp.baseTreeRef);
  const started = Date.now();
  let keep = true;
  try {
    const { env } = armSetup(o.arm, HARNESS);
    const armConfig = replayArmConfig(o.arm, HARNESS);
    const { forkSessionId, end } = await withTempConfig(armConfig, async (cfg) => {
      const saved = { ...process.env };
      Object.assign(process.env, env, { KOICHI_USER_CONFIG: cfg, KOICHI_KEY_DIR: join(stateDir, "keys") });
      try {
        return await continueFork(stateDir, fp);
      } finally {
        for (const k of [...Object.keys(env), "KOICHI_USER_CONFIG", "KOICHI_KEY_DIR"]) {
          if (saved[k] === undefined) delete process.env[k];
          else process.env[k] = saved[k];
        }
      }
    });
    let testsOk = true;
    let testTail = "";
    let testsError: true | undefined;
    if (ws.task.test?.cmd) {
      const t = await runTaskTests(ws.task.test.cmd, ws.dir, (ws.task.test.timeoutSec ?? 120) * 1000);
      testsOk = t.testsOk;
      testTail = t.testTail;
      testsError = t.testsError;
    }
    const m = turnMetrics(stateDir, forkSessionId);
    const db = new Database(join(stateDir, "harness.db"), { readonly: true });
    let answer = end.answer;
    let recallScore;
    try {
      answer = turnReports(db, stateDir, m.runId) || end.answer;
      if (recall) recallScore = scoreRecall(recall, await loadRecallValues(taskDir, ws.dir), answer, toolCallsFromDb(db, [m.runId]), ws.dir);
    } finally {
      db.close();
    }
    const lower = answer.toLowerCase();
    const answerOk = (ws.task.answer?.mustInclude ?? []).every((s) => lower.includes(s.toLowerCase()));
    const success = replaySuccess(answerOk, testsOk, end.status);
    keep = !success;
    return {
      tag, turnRunId: o.turnRunId, arm: o.arm, rep: o.rep, model: process.env["REPLAY_MODEL"] ?? "recorded", checkpointId: fp.checkpointId, checkpointSeq: fp.checkpointSeq,
      restored: ws.restored, removedFromBase: ws.removed, status: end.status, success,
      answerOk, testsOk, testTail, ...(testsError ? { testsError: true } : {}), wallMs: Date.now() - started, ...m, ...(recallScore ? { recall: recallScore } : {}),
    };
  } finally {
    removeWorkspace(ws);
    if (!keep && process.env["REPLAY_KEEP_STATE"] === undefined) rmSync(join(o.workDir, tag), { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [sourceState, workDir, outPath, runsArg, armsArg = "nofold,fold", repsArg = "1", taskId = "ctx-long-16"] = process.argv.slice(2);
  if (!sourceState || !workDir || !outPath || !runsArg) throw new Error("usage: replay.ts <state dir> <work dir> <out.jsonl> <turnRunId,...> [nofold,fold,cards,stale,clean,breaks,gist,trims,best,carry] [reps] [taskId]");
  const arms = parseArms(armsArg);
  for (let rep = 0; rep < Number(repsArg); rep++) {
    for (const turnRunId of runsArg.split(",")) {
      for (const arm of arms) {
        let line: string;
        try {
          line = JSON.stringify(await replayOnce({ sourceState, turnRunId, arm, rep, workDir, repo: "harness", taskId }));
        } catch (e) {
          line = JSON.stringify({ tag: `${turnRunId}-${arm}-${rep}`, error: String(e instanceof Error ? e.message : e).slice(0, 500) });
        }
        console.log(line);
        appendFileSync(outPath, `${line}\n`);
      }
    }
  }
}
