import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { finishRun } from "../core/event-log.ts";
import { actingProgram } from "../core/person.ts";
import { runGraph } from "../graph/executor.ts";
import { desugarManifest } from "../graph/desugar.ts";
import { parseManifest } from "../graph/manifest-schema.ts";
import type { GraphManifestSpec } from "../graph/nodes.ts";
import type { Mode } from "../protocol/common.ts";
import { ERROR_CODES } from "../protocol/errors.ts";
import { getTool } from "../tools/registry.ts";
import type { McpSet } from "../mcp/types.ts";
import { resolveGraphRunSetup, applyClientEnvelope } from "../runtime/graph-run.ts";
import { sanitizeCliText } from "../runtime/cli-sanitize.ts";
import { warnSkippedSettledJanitors } from "../runtime/hooks-home.ts";
import { PlanEnvelope } from "../protocol/files.ts";
import type { OutsideApprovals } from "../outside/approvals.ts";
import type { OutsideLauncher } from "../outside/launch.ts";
import type { DispatcherOptions } from "./dispatch.ts";
import { METHOD_NOT_FOUND, type ConnectionContext } from "./connection.ts";
import { collectSessionTurnRuns, canonicalProjectDir, isInsideProjects, isSessionTurnRun, recordRunProject, runStartedMeta } from "./project-access.ts";
import { requireApproveScope } from "./sessions/methods.ts";
import { jsonRpcError } from "./sessions/errors.ts";
import { activeTurnCount, assertRunLimit } from "./run-limit.ts";

interface GraphRunEntry {
  controller: AbortController;
  stoppedByProgram?: string;
  settled: Promise<unknown>;
  clientId?: string;
}

const registries = new WeakMap<object, Map<string, GraphRunEntry>>();
const liveRunMcps = new WeakMap<object, Set<McpSet>>();

function runMcpsFor(db: object): Set<McpSet> {
  let set = liveRunMcps.get(db);
  if (!set) {
    set = new Set();
    liveRunMcps.set(db, set);
  }
  return set;
}

export async function closeAllRunMcpSets(db: object): Promise<void> {
  const set = liveRunMcps.get(db);
  if (!set || set.size === 0) return;
  const toClose = [...set];
  set.clear();
  await Promise.allSettled(toClose.map((mcp) => mcp.close()));
}

function registryFor(db: object): Map<string, GraphRunEntry> {
  let reg = registries.get(db);
  if (!reg) {
    reg = new Map();
    registries.set(db, reg);
  }
  return reg;
}

export function countActiveGraphRuns(db: object, clientId: string): number {
  let count = 0;
  for (const entry of registryFor(db).values()) {
    if (entry.clientId === clientId) count++;
  }
  return count;
}

export const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out", "interrupted", "done_unverified"]);

export async function stopAllGraphRuns(db: object, timeoutMs: number): Promise<void> {
  const pending: Promise<unknown>[] = [];
  for (const entry of registryFor(db).values()) {
    try {
      entry.controller.abort();
    } catch {}
    pending.push(entry.settled);
  }
  if (pending.length === 0) return;
  await Promise.race([Promise.allSettled(pending), new Promise((r) => setTimeout(r, timeoutMs))]);
}

function readLimits(limits: unknown): { maxSteps?: number; maxTokens?: number; maxCostUsd?: number } {
  if (typeof limits !== "object" || limits === null) return {};
  const rec = limits as Record<string, unknown>;
  return {
    ...(typeof rec["maxSteps"] === "number" ? { maxSteps: rec["maxSteps"] } : {}),
    ...(typeof rec["maxTokens"] === "number" ? { maxTokens: rec["maxTokens"] } : {}),
    ...(typeof rec["maxCostUsd"] === "number" ? { maxCostUsd: rec["maxCostUsd"] } : {}),
  };
}

function newRunId(db: DispatcherOptions["db"]): string {
  for (let i = 0; i < 8; i++) {
    const runId = `run-${randomBytes(8).toString("hex")}`;
    const row = db.query("SELECT id FROM runs WHERE id = ?").get(runId) as { id: string } | null;
    if (!row) return runId;
  }
  return `run-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

async function handleRunsStart(
  params: unknown,
  ctx: ConnectionContext,
  opts: DispatcherOptions,
  outside?: { outsideApprovals?: OutsideApprovals; outsideLauncher?: OutsideLauncher },
): Promise<unknown> {
  const p = params as { manifest: unknown; mode: Mode; projectRoot: string; envelope?: unknown; limits?: unknown };
  if (p.mode === "auto") requireApproveScope(ctx);
  if (typeof p.projectRoot !== "string" || !isAbsolute(p.projectRoot) || !existsSync(p.projectRoot)) {
    throw jsonRpcError(ERROR_CODES.invalid_params, `projectRoot must be an existing absolute directory: ${String(p.projectRoot)}`);
  }
  const canonicalRoot = canonicalProjectDir(p.projectRoot);
  if (!canonicalRoot) {
    throw jsonRpcError(ERROR_CODES.invalid_params, `projectRoot must be an existing absolute directory: ${String(p.projectRoot)}`);
  }
  if (ctx.client?.maxRuns !== undefined) {
    const clientId = ctx.client.clientId;
    assertRunLimit(ctx.client, activeTurnCount(opts.sessions, clientId) + countActiveGraphRuns(opts.db, clientId));
  }
  const setup = resolveGraphRunSetup({
    catalog: opts.catalog,
    mode: p.mode,
    projectRoot: canonicalRoot,
    stateDir: opts.stateDir,
    ...(opts.providerFactory ? { providerFactory: opts.providerFactory } : {}),
    ...(outside?.outsideApprovals ? { outsideApprovals: outside.outsideApprovals } : {}),
    ...(outside?.outsideLauncher ? { outsideLauncher: outside.outsideLauncher } : {}),
    ...readLimits(p.limits),
  });
  if (!setup.ok) throw jsonRpcError(ERROR_CODES.invalid_params, setup.output);
  let manifest: GraphManifestSpec;
  try {
    manifest = parseManifest(p.manifest);
    const baseline = desugarManifest(manifest, {
      projectRoot: canonicalRoot,
      registry: setup.execOpts.registry ?? opts.catalog.base,
      ...(setup.execOpts.outsideRootPolicy ? { outsideRootPolicy: setup.execOpts.outsideRootPolicy } : {}),
      ...(setup.execOpts.harnessRoot !== undefined ? { harnessRoot: setup.execOpts.harnessRoot } : {}),
    });
    if (p.envelope !== undefined) {
      const parsed = PlanEnvelope.safeParse(p.envelope);
      if (!parsed.success) {
        throw jsonRpcError(ERROR_CODES.invalid_params, `invalid envelope: ${parsed.error.issues.map((i) => `${i.path.join(".") || "envelope"}: ${i.message}`).join("; ")}`);
      }
      const runReg = setup.execOpts.registry ?? opts.catalog.base;
      manifest = applyClientEnvelope(manifest, parsed.data, baseline.planEnvelope, (tool) => getTool(runReg, tool)?.mcp !== undefined);
      desugarManifest(manifest, {
        projectRoot: canonicalRoot,
        registry: setup.execOpts.registry ?? opts.catalog.base,
        ...(setup.execOpts.outsideRootPolicy ? { outsideRootPolicy: setup.execOpts.outsideRootPolicy } : {}),
        ...(setup.execOpts.harnessRoot !== undefined ? { harnessRoot: setup.execOpts.harnessRoot } : {}),
      });
    }
  } catch (e) {
    void setup.execOpts.guides?.close();
    void setup.execOpts.mcp?.close();
    if (e instanceof Error && "code" in e) throw e;
    throw jsonRpcError(ERROR_CODES.invalid_params, e instanceof Error ? e.message : String(e));
  }
  const runId = newRunId(opts.db);
  recordRunProject(opts.db, runId, canonicalRoot, p.mode);
  const controller = new AbortController();
  const mcp = setup.execOpts.mcp;
  if (mcp) runMcpsFor(opts.db).add(mcp);
  const pending = runGraph(opts.db, runId, manifest, {
    ...setup.execOpts,
    signal: controller.signal,
    stoppedByProgram: () => registryFor(opts.db).get(runId)?.stoppedByProgram,
  });
  const warned = pending.then((outcome) => {
    if (outcome.status === "succeeded") {
      warnSkippedSettledJanitors(setup.execOpts.hooks, (w) => console.error(sanitizeCliText(w)));
    }
    return outcome;
  });
  const graphRuns = registryFor(opts.db);
  graphRuns.set(runId, { controller, ...(ctx.client !== null ? { clientId: ctx.client.clientId } : {}), settled: warned.then(
    () => undefined,
    () => undefined,
  ) });
  const cleanupRun = (): void => {
    graphRuns.delete(runId);
    void setup.execOpts.guides?.close();
    if (mcp) {
      runMcpsFor(opts.db).delete(mcp);
      void mcp.close();
    }
  };
  pending.then(cleanupRun, cleanupRun);
  return { runId };
}

async function handleRunsList(params: unknown, ctx: ConnectionContext, opts: DispatcherOptions): Promise<unknown> {
  const p = params as { limit?: number };
  const limit = p.limit ?? 100;
  const rows = opts.db.query("SELECT id, status FROM runs ORDER BY rowid DESC LIMIT ?").all(limit) as {
    id: string;
    status: string;
  }[];
  const sessionTurns = collectSessionTurnRuns(opts.db);
  const projects = ctx.client?.projects;
  const runs: { runId: string; status: string; mode?: string }[] = [];
  for (const row of rows) {
    if (sessionTurns.has(row.id)) continue;
    const meta = runStartedMeta(opts.db, row.id);
    if (projects && projects.length > 0) {
      if (!meta || !isInsideProjects(meta.projectRoot, projects)) continue;
    }
    runs.push(meta?.mode ? { runId: row.id, status: row.status, mode: meta.mode } : { runId: row.id, status: row.status });
  }
  return { runs };
}

async function handleRunsCancel(params: unknown, ctx: ConnectionContext, opts: DispatcherOptions): Promise<unknown> {
  const p = params as { runId: string };
  const row = opts.db.query("SELECT status FROM runs WHERE id = ?").get(p.runId) as { status: string } | null;
  if (!row) throw jsonRpcError(ERROR_CODES.not_found, `unknown run: ${p.runId}`);
  if (isSessionTurnRun(opts.db, p.runId)) throw jsonRpcError(ERROR_CODES.not_found, `unknown run: ${p.runId}`);
  if (TERMINAL_RUN_STATUSES.has(row.status)) {
    throw jsonRpcError(ERROR_CODES.invalid_state, `run ${p.runId} is already ${row.status}`);
  }
  const entry = registryFor(opts.db).get(p.runId);
  const program = actingProgram(ctx.client);
  const stopped = { reason: "interrupted", ...(program !== undefined ? { program } : {}) };
  if (entry) {
    if (!entry.controller.signal.aborted && program !== undefined) entry.stoppedByProgram = program;
    entry.controller.abort();
    if (row.status === "paused") {
      try {
        finishRun(opts.db, p.runId, "run.interrupted", stopped, "interrupted", { actor: "user" });
      } catch {
        const cur = opts.db.query("SELECT status FROM runs WHERE id = ?").get(p.runId) as { status: string } | null;
        throw jsonRpcError(ERROR_CODES.invalid_state, `run ${p.runId} is already ${cur?.status ?? "finished"}`);
      }
    }
    return { runId: p.runId };
  }
  if (row.status === "paused") {
    try {
      finishRun(opts.db, p.runId, "run.interrupted", stopped, "interrupted", { actor: "user" });
    } catch {
      const cur = opts.db.query("SELECT status FROM runs WHERE id = ?").get(p.runId) as { status: string } | null;
      throw jsonRpcError(ERROR_CODES.invalid_state, `run ${p.runId} is already ${cur?.status ?? "finished"}`);
    }
    return { runId: p.runId };
  }
  throw jsonRpcError(ERROR_CODES.invalid_state, `run ${p.runId} is not running in this daemon`);
}

export async function handleRunsMethod(
  method: string,
  params: unknown,
  ctx: ConnectionContext,
  opts: DispatcherOptions,
  outside?: { outsideApprovals?: OutsideApprovals; outsideLauncher?: OutsideLauncher },
): Promise<unknown> {
  if (method === "runs.start") return handleRunsStart(params, ctx, opts, outside);
  if (method === "runs.list") return handleRunsList(params, ctx, opts);
  if (method === "runs.cancel") return handleRunsCancel(params, ctx, opts);
  throw Object.assign(new Error(`method not implemented: ${method}`), { code: METHOD_NOT_FOUND });
}
