import type { SqlDb as Database } from "../core/sqlite.ts";
import { diffTrees } from "../core/store/diff.ts";
import { belongsTo, projectRootReal, queryCheckpoints } from "./checkpoint-load.ts";
import type { CommandResult } from "./checkpoint-cmd.ts";
import { stripGlobalFlags } from "./store-cmd.ts";

const USAGE = "usage: cli.ts run diff <runA> <runB> [--project-root dir]";

interface RunSide {
  runId: string;
  status: string;
  files: string[];
  tools: Record<string, number>;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  verifier: { ok: boolean; label: string } | null;
  endTree: string | null;
}

function verifierOf(db: Database, runId: string): { ok: boolean; label: string } | null {
  const rows = db
    .query("SELECT verifier FROM checkpoints WHERE run_id = ? AND verifier IS NOT NULL ORDER BY id DESC LIMIT 1")
    .all(runId) as { verifier: string }[];
  for (const r of rows) {
    try {
      const v = JSON.parse(r.verifier) as { ok?: unknown; label?: unknown };
      if (typeof v.ok === "boolean") return { ok: v.ok, label: typeof v.label === "string" ? v.label : v.ok ? "PASS" : "FAIL" };
    } catch {}
  }
  const ev = db
    .query("SELECT kind FROM events WHERE run_id = ? AND kind IN ('verifier.passed', 'verifier.failed') ORDER BY seq DESC LIMIT 1")
    .get(runId) as { kind: string } | null;
  return ev ? { ok: ev.kind === "verifier.passed", label: ev.kind === "verifier.passed" ? "PASS" : "FAIL" } : null;
}

function side(db: Database, stateDir: string, rootReal: string, runId: string): RunSide {
  const run = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
  if (!run) throw new Error(`run ${runId} not found`);
  const ckpts = queryCheckpoints(db, "WHERE c.run_id = ? AND c.tree_ref IS NOT NULL ORDER BY c.id ASC", [runId]).filter(
    (c) => c.trigger !== "PRE_RESTORE" && c.trigger !== "EXTERNAL_USER_EDIT",
  );
  if (ckpts.length > 0 && !belongsTo(stateDir, ckpts[0]!, rootReal)) {
    throw new Error(`run ${runId} belongs to another project; pass --project-root`);
  }
  const base = ckpts[0]?.treeRef ?? null;
  const end = ckpts[ckpts.length - 1]?.treeRef ?? null;
  const files = base !== null && end !== null ? diffTrees(stateDir, base, end).map((c) => c.rel) : [];
  const tools: Record<string, number> = {};
  for (const r of db
    .query("SELECT json_extract(payload, '$.tool') AS tool, COUNT(*) AS n FROM events WHERE run_id = ? AND kind = 'tool.result' GROUP BY tool ORDER BY tool")
    .all(runId) as { tool: string | null; n: number }[]) {
    if (r.tool) tools[r.tool] = r.n;
  }
  const usage = db
    .query("SELECT COALESCE(SUM(tokens_in), 0) AS i, COALESCE(SUM(tokens_out), 0) AS o, COALESCE(SUM(cost_usd), 0) AS c FROM events WHERE run_id = ?")
    .get(runId) as { i: number; o: number; c: number };
  return {
    runId,
    status: run.status,
    files,
    tools,
    tokensIn: usage.i,
    tokensOut: usage.o,
    costUsd: usage.c,
    verifier: verifierOf(db, runId),
    endTree: end,
  };
}

export function runRunDiff(rawArgs: string[], ctx: { db: Database; stateDir: string; projectRoot: string }): CommandResult {
  const args = stripGlobalFlags(rawArgs);
  if (args.length !== 2) throw new Error(USAGE);
  const rootReal = projectRootReal(ctx.projectRoot);
  const a = side(ctx.db, ctx.stateDir, rootReal, args[0]!);
  const b = side(ctx.db, ctx.stateDir, rootReal, args[1]!);
  const inB = new Set(b.files);
  const inA = new Set(a.files);
  const endsDiffer = a.endTree !== null && b.endTree !== null ? diffTrees(ctx.stateDir, a.endTree, b.endTree).map((c) => c.rel) : null;
  const strip = ({ endTree: _e, ...rest }: RunSide) => rest;
  return {
    exitCode: 0,
    output: {
      a: strip(a),
      b: strip(b),
      files: {
        onlyA: a.files.filter((f) => !inB.has(f)),
        onlyB: b.files.filter((f) => !inA.has(f)),
        both: a.files.filter((f) => inB.has(f)),
      },
      endStateDiffers: endsDiffer,
      costDeltaUsd: b.costUsd - a.costUsd,
    },
  };
}
