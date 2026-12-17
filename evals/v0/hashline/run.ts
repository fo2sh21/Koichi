import { defaultCatalog } from "../../../src/tools/catalog.ts";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SqlDb as Database } from "../../../src/core/sqlite.ts";
import { openLog, type LogEvent } from "../../../src/core/event-log.ts";
import { defaultStateDir } from "../../../src/core/state-dir.ts";
import { runGraph } from "../../../src/graph/executor.ts";
import { buildReActGraph } from "../../../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../../../src/providers/stub.ts";
import type { DialectProfile } from "../../../src/providers/profiles.ts";
import type { Provider } from "../../../src/providers/types.ts";
import { editFileTool } from "../../../src/tools/edit_file.ts";
import { readFileTool } from "../../../src/tools/read_file.ts";
import { createRegistry } from "../../../src/tools/registry.ts";
import { resolveCliLiveOptions } from "../../../src/runtime/cli-live.ts";
import { metricsFromEvents } from "../metrics.ts";
import { benchReadFileTool, hashlineEditTool } from "./tools.ts";
import { expectedAfter, startContent, stubHashEditArgs, TASKS, type BenchTask } from "./tasks.ts";
import { writeBenchReport, renderBenchMarkdown, type BenchReport } from "./report.ts";

export type Arm = "str_replace" | "hashline";

export const SYS =
  "You are a precise file-editing agent. Read the named file, then apply exactly " +
  "the requested change with the edit tool. Make no other changes.";

const STUB_USAGE = { inputTokens: 200, outputTokens: 20, providerCostUsd: 0.0002 };
const EDIT_TOOLS: Record<Arm, string> = { str_replace: "edit_file", hashline: "hashline_edit" };

export interface BenchTaskResult {
  id: string;
  task: string;
  arm: Arm;
  success: boolean;
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  toolCalls: number;
  editAttempts: number;
  status: string;
  failReason?: string;
}

export interface ArmSummary {
  arm: Arm;
  total: number;
  successes: number;
  successRate: number;
  meanToolCalls: number;
  meanEditAttempts: number;
  failReasons: Record<string, number>;
  tokensIn: number;
  tokensOut: number;
  totalCostUsd: number;
  costPerSuccess: number | null;
  skipped: number;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function usageTotals(events: LogEvent[]): { cost: number; tokensIn: number; tokensOut: number } {
  let cost = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  for (const e of events) {
    if (e.kind !== "model.response") continue;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(e.payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    const u = payload.usage as Record<string, unknown> | undefined;
    if (typeof u !== "object" || u === null) continue;
    const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    cost += num(u.priceUsd ?? u.providerCostUsd);
    tokensIn += num(payload.promptTokens ?? u.inputTokens);
    tokensOut += num(u.outputTokens);
  }
  return { cost, tokensIn, tokensOut };
}

function editEvents(events: LogEvent[], arm: Arm): { errors: string[]; attempts: number } {
  const tool = EDIT_TOOLS[arm];
  const errors: string[] = [];
  let attempts = 0;
  for (const e of events) {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(e.payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (payload.tool !== tool) continue;
    if (e.kind === "tool.result") {
      attempts += 1;
      if (payload.ok === false) errors.push(String(payload.error ?? "unknown"));
    } else if (e.kind === "tool.denied") {
      attempts += 1;
      errors.push(String(payload.reason ?? "denied"));
    }
  }
  return { errors, attempts };
}

function classifyEditError(msg: string): string {
  if (/hash mismatch/.test(msg)) return "hash_mismatch";
  if (/no match for old_string/.test(msg)) return "no_match";
  if (/matches \d+ regions/.test(msg)) return "ambiguous";
  if (/before writing it|changed since it was read/.test(msg)) return "stale_read";
  return "other";
}

function stubFor(task: BenchTask, arm: Arm) {
  const editArgs =
    arm === "hashline"
      ? stubHashEditArgs(task)
      : { path: task.file, old_string: task.strReplace.oldString, new_string: task.strReplace.newString };
  return createStubProvider((_req, turn) => {
    if (turn === 0) return stubTurn({ calls: [{ name: "read_file", args: { path: task.file } }], usage: STUB_USAGE });
    if (turn === 1) {
      return stubTurn({
        text: "applying the requested edit",
        calls: [{ name: EDIT_TOOLS[arm], args: editArgs }],
        usage: STUB_USAGE,
      });
    }
    return stubTurn({ text: "done", usage: STUB_USAGE, control: { stopReason: "completed" } });
  });
}

export interface TaskRunOpts {
  db: Database;
  runId: string;
  task: BenchTask;
  arm: Arm;
  stateDir: string;
  provider: Provider;
  profile: DialectProfile;
  model?: string;
}

export async function runBenchTask(opts: TaskRunOpts): Promise<{ result: BenchTaskResult; events: LogEvent[] }> {
  const root = mkdtempSync(join(tmpdir(), "lma-hashline-"));
  try {
    writeFileSync(join(root, opts.task.file), startContent(opts.task));
    const registry =
      opts.arm === "hashline"
        ? createRegistry([benchReadFileTool, hashlineEditTool])
        : createRegistry([readFileTool, editFileTool]);
    const manifest = buildReActGraph({
      id: "hashline",
      maxIterations: 20,
      declaredEffectClass: "file_write",
      prompt: `${SYS}\n\nTask: ${opts.task.instruction}`,
    });
    const outcome = await runGraph(opts.db, opts.runId, manifest, {
      mode: "build",
      projectRoot: root,
      stateDir: opts.stateDir,
      approvePlan: true,
      provider: opts.provider,
      profile: opts.profile,
      ...(opts.model ? { model: opts.model } : {}),
      registry,
      maxSteps: 60,
    });
    let actual: string | null = null;
    try {
      actual = readFileSync(join(root, opts.task.file), "utf8");
    } catch {
      actual = null;
    }
    const success = actual === expectedAfter(opts.task);
    const totals = usageTotals(outcome.events);
    const m = metricsFromEvents(outcome.events);
    const edits = editEvents(outcome.events, opts.arm);
    const status = outcome.pauseReason ?? outcome.reason ?? outcome.status;
    let failReason: string | undefined;
    if (!success) {
      if (edits.attempts === 0) failReason = "no_edit";
      else if (edits.errors.length > 0 && edits.errors.length === edits.attempts) {
        failReason = classifyEditError(edits.errors[0] as string);
      } else failReason = "wrong_result";
    }
    return {
      result: {
        id: opts.runId,
        task: opts.task.id,
        arm: opts.arm,
        success,
        costUsd: totals.cost,
        tokensIn: totals.tokensIn,
        tokensOut: totals.tokensOut,
        toolCalls: m.toolCalls,
        editAttempts: edits.attempts,
        status,
        ...(failReason ? { failReason } : {}),
      },
      events: outcome.events,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function summarizeArm(arm: Arm, results: BenchTaskResult[]): ArmSummary {
  const live = results.filter((r) => r.status !== "skipped");
  const successes = live.filter((r) => r.success).length;
  const failReasons: Record<string, number> = {};
  for (const r of live) {
    if (!r.success && r.failReason) failReasons[r.failReason] = (failReasons[r.failReason] ?? 0) + 1;
  }
  return {
    arm,
    total: live.length,
    successes,
    successRate: live.length > 0 ? successes / live.length : 0,
    meanToolCalls: live.length > 0 ? live.reduce((a, r) => a + r.toolCalls, 0) / live.length : 0,
    meanEditAttempts: live.length > 0 ? live.reduce((a, r) => a + r.editAttempts, 0) / live.length : 0,
    failReasons,
    tokensIn: live.reduce((a, r) => a + r.tokensIn, 0),
    tokensOut: live.reduce((a, r) => a + r.tokensOut, 0),
    totalCostUsd: live.reduce((a, r) => a + r.costUsd, 0),
    costPerSuccess: successes > 0 ? live.reduce((a, r) => a + r.costUsd, 0) / successes : null,
    skipped: results.length - live.length,
  };
}

export interface BenchOpts {
  providerSpec?: string;
  arms?: Arm[];
  limit?: number;
  maxUsd?: number;
  editPolicy?: "exact" | "cascade";
  label?: string;
  outDir?: string;
}

const STUB_PROFILE: DialectProfile = {
  id: "bench",
  baseUrl: "",
  keyRequired: true,
  maxTokensField: "max_tokens",
  streaming: false,
  streamingToolCalls: true,
  passBack: "none",
  includeUsage: false,
};

export async function runBench(opts: BenchOpts = {}): Promise<{ report: BenchReport; jsonPath: string; mdPath: string }> {
  const providerSpec = opts.providerSpec ?? "stub";
  const arms = opts.arms ?? ["str_replace", "hashline"];
  const maxUsd = opts.maxUsd ?? 0.5;
  const tasks = opts.limit !== undefined ? TASKS.slice(0, opts.limit) : TASKS;
  const harnessRoot = join(import.meta.dir, "..", "..", "..");

  const db = openLog(":memory:");
  const stateDir = mkdtempSync(join(tmpdir(), "lma-hashline-state-"));
  const stub = providerSpec === "stub";
  let live: { provider?: Provider; profile?: DialectProfile; model?: string } | undefined;
  if (!stub) {
    const resolved = resolveCliLiveOptions(defaultCatalog(), [providerSpec], defaultStateDir(), harnessRoot);
    if (!resolved.ok) throw new Error(resolved.output);
    live = resolved.modelOpts;
    if (!live.provider) throw new Error(`provider "${providerSpec}" resolved without a provider`);
  }
  const editPolicy = opts.editPolicy ?? live?.profile?.editPolicy ?? "exact";
  const profile: DialectProfile = { ...(live?.profile ?? STUB_PROFILE), editPolicy };

  const results: BenchTaskResult[] = [];
  let spent = 0;
  for (const arm of arms) {
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i] as BenchTask;
      const runId = `hb-${arm}-${i}`;
      if (!stub && spent >= maxUsd) {
        results.push({
          id: runId, task: task.id, arm, success: false, costUsd: 0, tokensIn: 0, tokensOut: 0,
          toolCalls: 0, editAttempts: 0, status: "skipped", failReason: "budget",
        });
        continue;
      }
      const provider = stub ? stubFor(task, arm) : (live as { provider: Provider }).provider;
      const ran = await runBenchTask({
        db, runId, task, arm, stateDir, provider, profile,
        ...(live?.model ? { model: live.model } : {}),
      });
      spent += ran.result.costUsd;
      results.push(ran.result);
    }
  }
  db.close();

  const label = (opts.label ?? `hashline-${providerSpec.replace(/\//g, "-")}`).replace(/\//g, "-");
  const report: BenchReport = {
    label,
    provider: providerSpec,
    editPolicy,
    arms: arms.map((arm) => summarizeArm(arm, results.filter((r) => r.arm === arm))),
    tasks: results,
    ...(!stub ? { takenAt: new Date().toISOString() } : {}),
  };
  const outDir = opts.outDir ?? join(harnessRoot, "evals", "v0", "out");
  const { jsonPath, mdPath } = writeBenchReport(outDir, label, report);
  return { report, jsonPath, mdPath };
}

export async function main(): Promise<void> {
  const armRaw = arg("--arm");
  const limitRaw = arg("--limit");
  const policyRaw = arg("--edit-policy");
  if (policyRaw !== undefined && policyRaw !== "exact" && policyRaw !== "cascade") {
    console.error(`bad --edit-policy "${policyRaw}"; want exact|cascade`);
    process.exitCode = 2;
    return;
  }
  if (armRaw !== undefined && armRaw !== "str_replace" && armRaw !== "hashline" && armRaw !== "both") {
    console.error(`bad --arm "${armRaw}"; want str_replace|hashline|both`);
    process.exitCode = 2;
    return;
  }
  const maxRaw = arg("--max-usd");
  try {
    const out = await runBench({
      providerSpec: arg("--provider") ?? "stub",
      arms: armRaw === undefined || armRaw === "both" ? ["str_replace", "hashline"] : [armRaw],
      ...(limitRaw !== undefined ? { limit: Number(limitRaw) } : {}),
      ...(maxRaw !== undefined ? { maxUsd: Number(maxRaw) } : {}),
      ...(policyRaw !== undefined ? { editPolicy: policyRaw } : {}),
      ...(arg("--label") !== undefined ? { label: arg("--label") as string } : {}),
    });
    console.log(renderBenchMarkdown(out.report));
    console.log(`wrote ${out.jsonPath}`);
    console.log(`wrote ${out.mdPath}`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 2;
  }
}

if (import.meta.main) await main();
