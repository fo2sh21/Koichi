/**
 * #3b: deeper golden record per scenario, beside the [kind, actor, parentKind] sequences.
 * Pins budget counters, each call's outcome state, stable payload fields per event, and the files
 * left on disk (project root and its sibling dirs). Temp paths are masked, separators become /,
 * file mtimes are dropped, and ids, hashes and clock fields are not picked, so the record is
 * identical across checkouts.
 *
 * Captured by `bun scripts/capture-golden-deep.ts` from a committed tree. Never regenerate to make it pass.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { readRun } from "../../src/core/event-log.ts";
import { takeLastOutcomes, type GoldenScenario, type ScenarioCtx } from "./scenarios.ts";

const PICKED = ["nodeId", "tool", "ok", "reason", "subReason", "status", "pauseReason", "error", "effectClass", "stopReason", "verdict", "passed", "summary"] as const;

const VOLATILE = new Set(["preMtimeMs", "postMtimeMs"]);

export interface DeepRecord {
  outcomes: { status: string; terminal: boolean; state: unknown }[];
  budgets: Record<string, { steps_used: number; tokens_used: number; cost_used: number }>;
  payloads: Record<string, Record<string, unknown>[]>;
  disk: Record<string, string>;
}

function walk(dir: string, base: string, skip: Set<string>, out: Record<string, string>): void {
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    if (dir === base && skip.has(name)) continue;
    if (statSync(abs).isDirectory()) walk(abs, base, skip, out);
    else out[relative(base, abs).split("\\").join("/")] = createHash("sha256").update(readFileSync(abs)).digest("hex");
  }
}

function mask(value: unknown, scratchDir: string): unknown {
  let text = JSON.stringify(value);
  const dirs = new Set([scratchDir, realpathSync(scratchDir)]);
  for (const d of dirs) {
    for (const form of [d, d.split("\\").join("/")]) {
      text = text.split(JSON.stringify(form).slice(1, -1)).join("<DIR>");
    }
  }
  return JSON.parse(text.split("\\\\").join("/"), (k, v) => (VOLATILE.has(k) ? undefined : v));
}

export async function deepRecord(sc: GoldenScenario, ctx: ScenarioCtx): Promise<DeepRecord> {
  const res = await sc.run(ctx);
  const outcomes = takeLastOutcomes();
  const scratchDir = dirname(ctx.root);
  const budgets: DeepRecord["budgets"] = {};
  const payloads: DeepRecord["payloads"] = {};
  for (const runId of Object.keys(res.runs)) {
    const b = ctx.db.query("SELECT steps_used, tokens_used, cost_used FROM budgets WHERE run_id = ?").get(runId) as DeepRecord["budgets"][string];
    budgets[runId] = { steps_used: b.steps_used, tokens_used: b.tokens_used, cost_used: Number(b.cost_used.toFixed(9)) };
    payloads[runId] = readRun(ctx.db, runId).map((e) => {
      const p = JSON.parse(e.payload) as Record<string, unknown>;
      const picked: Record<string, unknown> = {};
      for (const k of PICKED) if (k in p) picked[k] = p[k];
      return picked;
    });
  }
  const disk: Record<string, string> = {};
  walk(scratchDir, scratchDir, new Set(["state", "runs.db", "runs.db-wal", "runs.db-shm"]), disk);
  return mask(
    {
      outcomes: outcomes.map((o) => ({ status: o.pauseReason ? `${o.status}:${o.pauseReason}` : o.status, terminal: o.terminal, state: o.state })),
      budgets,
      payloads,
      disk,
    },
    scratchDir,
  ) as DeepRecord;
}
