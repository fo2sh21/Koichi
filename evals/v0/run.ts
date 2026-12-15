import { defaultCatalog } from "../../src/tools/catalog.ts";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../../src/core/event-log.ts";
import { defaultStateDir } from "../../src/core/state-dir.ts";
import { resolveCliLiveOptions } from "../../src/runtime/cli-live.ts";
import { fixtureDir, loadCorpus, selectSubset } from "./corpus.ts";
import { summarize, summarizeCorpus, type TaskResult } from "./metrics.ts";
import { renderMarkdown, writeReport } from "./report.ts";
import { runCorpusTask, runGoldenTasks } from "./tasks.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function has(name: string): boolean {
  return process.argv.includes(name);
}

export interface EvalOpts {
  providerSpec?: string;
  label?: string;
  all?: boolean;
  limit?: number;
  maxUsd?: number;
  outDir?: string;
}

export async function runEval(opts: EvalOpts = {}): Promise<{ jsonPath: string; mdPath: string; markdown: string }> {
  const providerSpec = opts.providerSpec ?? "stub";
  const label = (opts.label ?? providerSpec).replace(/\//g, "-");
  const maxUsd = opts.maxUsd ?? 0.5;
  const harnessRoot = join(import.meta.dir, "..", "..");
  const dir = fixtureDir();
  const { files, queries } = loadCorpus(dir);
  const selected = opts.all === true ? [...queries] : selectSubset(queries, files);
  const tasks = opts.limit !== undefined ? selected.slice(0, opts.limit) : selected;

  const db = openLog(":memory:");
  const stateDir = mkdtempSync(join(tmpdir(), "lma-eval-state-"));
  const stub = providerSpec === "stub";
  let live: { provider?: import("../../src/providers/types.ts").Provider; profile?: import("../../src/providers/profiles.ts").DialectProfile; model?: string } | undefined;
  if (!stub) {
    const resolved = resolveCliLiveOptions(defaultCatalog(), [providerSpec], defaultStateDir(), harnessRoot);
    if (!resolved.ok) throw new Error(resolved.output);
    live = resolved.modelOpts;
    if (!live.provider) throw new Error(`provider "${providerSpec}" resolved without a provider`);
  }

  const corpusTasks: TaskResult[] = [];
  const corpusEvents: import("../../src/core/event-log.ts").LogEvent[] = [];
  const failedEvents: string[] = [];
  let spent = 0;
  for (let i = 0; i < tasks.length; i++) {
    const q = tasks[i]!;
    if (!stub && spent >= maxUsd) {
      corpusTasks.push({
        id: `v0-c${i}`,
        suite: "corpus",
        name: q.q,
        success: false,
        costUsd: 0,
        promptTokens: 0,
        cacheReadTokens: 0,
        toolCalls: 0,
        status: "skipped",
        reason: "budget",
        answerable: !q.no_answer && q.gold !== null,
      });
      continue;
    }
    const ran = await runCorpusTask({
      db,
      runId: `v0-c${i}`,
      query: q,
      files,
      corpusDir: dir,
      stateDir,
      ...(live?.provider ? { provider: live.provider } : {}),
      ...(live?.profile ? { profile: live.profile } : {}),
      ...(live?.model ? { model: live.model } : {}),
    });
    spent += ran.result.costUsd;
    corpusTasks.push(ran.result);
    corpusEvents.push(...ran.events);
    if (!stub && !ran.result.success) {
      for (const e of ran.events) failedEvents.push(JSON.stringify(e));
    }
  }

  const golden = await runGoldenTasks(db, stateDir);
  db.close();

  const corpus = { ...summarize(corpusTasks, corpusEvents), ...summarizeCorpus(corpusTasks) };
  const goldenSummary = summarize(golden.results, golden.events);
  const overall = summarize([...corpusTasks, ...golden.results], [...corpusEvents, ...golden.events]);
  const report = {
    label,
    provider: providerSpec,
    corpus,
    golden: goldenSummary,
    overall,
    corpusTasks,
    goldenTasks: golden.results,
    ...(!stub ? { takenAt: new Date().toISOString() } : {}),
  };
  const outDir = opts.outDir ?? join(harnessRoot, "evals", "v0", "out");
  const { jsonPath, mdPath } = writeReport(outDir, label, report);
  if (failedEvents.length > 0) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, `${label}.failed-events.jsonl`), `${failedEvents.join("\n")}\n`);
  }
  return { jsonPath, mdPath, markdown: renderMarkdown(report) };
}

export async function main(): Promise<void> {
  const limitRaw = arg("--limit");
  let out: { jsonPath: string; mdPath: string; markdown: string };
  try {
    out = await runEval({
    providerSpec: arg("--provider") ?? "stub",
    ...(arg("--label") !== undefined ? { label: arg("--label")! } : {}),
    ...(has("--all") ? { all: true as const } : {}),
    ...(limitRaw !== undefined ? { limit: Number(limitRaw) } : {}),
    ...((() => {
      const v = arg("--max-usd");
      return v !== undefined ? { maxUsd: Number(v) } : {};
    })()),
  });
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 2;
    return;
  }
  console.log(out.markdown);
  console.log(`wrote ${out.jsonPath}`);
  console.log(`wrote ${out.mdPath}`);
}

if (import.meta.main) await main();
