import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SqlDb as Database } from "../../src/core/sqlite.ts";
import type { LogEvent } from "../../src/core/event-log.ts";
import { runGraph } from "../../src/graph/executor.ts";
import { buildReActGraph } from "../../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../../src/providers/stub.ts";
import type { Provider } from "../../src/providers/types.ts";
import type { DialectProfile } from "../../src/providers/profiles.ts";
import { readFileTool } from "../../src/tools/read_file.ts";
import { createRegistry } from "../../src/tools/registry.ts";
import { searchCorpusTool } from "../../src/tools/search_corpus.ts";
import { GOLDEN, seedProject, takeLastOutcomes } from "../../tests/golden/scenarios.ts";
import { isAbstain, normPath, scoreFinal, type CorpusFile, type CorpusQuery } from "./corpus.ts";
import { metricsFromEvents, type TaskResult } from "./metrics.ts";

export const SYS =
  "You are a careful file-search agent. Search the corpus with search_corpus, " +
  "then answer using ONLY what you read via read_file. If nothing relevant is " +
  "returned, reply with exactly: ABSTAIN: <reason>. Never invent totals, codes, or file contents.";

const STUB_USAGE = { inputTokens: 200, outputTokens: 20, providerCostUsd: 0.0002 };

export const GOLDEN_NAMES = [
  "direct-read",
  "direct-write",
  "react-three-turn",
  "plan-verify-repair",
  "approval-pause-resume",
];

export function longestWord(q: string): string {
  const words = q.match(/[A-Za-z0-9]+/g) ?? ["q"];
  let best = words[0]!;
  for (const w of words) if (w.length > best.length) best = w;
  return best;
}

function listFilesSorted(dir: string, base: string = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, base), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const rel = base.length > 0 ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFilesSorted(dir, rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

export function findTopHit(filesDir: string, word: string): { rel: string; firstLine: string } | null {
  const needle = word.toLowerCase();
  for (const rel of listFilesSorted(filesDir)) {
    const text = readFileSync(join(filesDir, rel), "utf8");
    if (text.toLowerCase().includes(needle)) {
      return { rel: normPath(rel), firstLine: text.split("\n")[0] ?? "" };
    }
  }
  return null;
}

function statusOf(o: { status: string; pauseReason?: string; reason?: string }): string {
  if (o.pauseReason) return `${o.status}:${o.pauseReason}`;
  if (o.reason) return `${o.status}:${o.reason}`;
  return o.status;
}

export interface CorpusRunOpts {
  db: Database;
  runId: string;
  query: CorpusQuery;
  files: Map<string, CorpusFile>;
  corpusDir: string;
  stateDir: string;
  provider?: Provider;
  profile?: DialectProfile;
  model?: string;
}

export async function runCorpusTask(opts: CorpusRunOpts): Promise<{ result: TaskResult; final: string; events: LogEvent[] }> {
  const word = longestWord(opts.query.q);
  const topHit = findTopHit(join(opts.corpusDir, "files"), word);
  const provider =
    opts.provider ??
    createStubProvider((_req, turn) => {
      if (turn === 0) {
        return stubTurn({ calls: [{ name: "search_corpus", args: { pattern: word } }], usage: STUB_USAGE });
      }
      if (topHit) {
        return stubTurn({
          text: topHit.firstLine,
          calls: [{ name: "read_file", args: { path: join("files", topHit.rel) } }],
          usage: STUB_USAGE,
          control: { stopReason: "completed" },
        });
      }
      return stubTurn({ text: "ABSTAIN: no results", usage: STUB_USAGE, control: { stopReason: "completed" } });
    });
  const root = mkdtempSync(join(tmpdir(), "lma-eval-"));
  try {
    cpSync(join(opts.corpusDir, "files"), join(root, "files"), { recursive: true });
    const manifest = buildReActGraph({
      id: "eval-v0",
      maxIterations: 30,
      declaredEffectClass: "read",
      prompt: `${SYS}\n\nQuestion: ${opts.query.q}`,
    });
    const outcome = await runGraph(opts.db, opts.runId, manifest, {
      mode: "build",
      projectRoot: root,
      stateDir: opts.stateDir,
      approvePlan: true,
      provider,
      ...(opts.profile ? { profile: opts.profile } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      registry: createRegistry([searchCorpusTool, readFileTool]),
      maxSteps: 100,
    });
    const final = typeof outcome.state.finalAnswer === "string" ? outcome.state.finalAnswer : "";
    const answerable = !opts.query.no_answer && opts.query.gold !== null;
    const readText = (rel: string): string => readFileSync(join(opts.corpusDir, rel), "utf8");
    const success = scoreFinal(opts.query, opts.files, final, readText);
    const m = metricsFromEvents(outcome.events);
    return {
      result: {
        id: opts.runId,
        suite: "corpus",
        name: opts.query.q,
        success,
        costUsd: m.costUsd,
        promptTokens: m.promptTokens,
        cacheReadTokens: m.cacheReadTokens,
        toolCalls: m.toolCalls,
        status: statusOf(outcome),
        ...(outcome.reason || outcome.pauseReason ? { reason: outcome.pauseReason ?? outcome.reason } : {}),
        answerable,
        ...(answerable ? { falseAbstain: isAbstain(final) } : { falseAnswer: !isAbstain(final) }),
        ...(success ? {} : { final: final.slice(0, 500) }),
      },
      final,
      events: outcome.events,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function runGoldenTasks(
  db: Database,
  stateDir: string,
): Promise<{ results: TaskResult[]; events: LogEvent[] }> {
  const results: TaskResult[] = [];
  const events: LogEvent[] = [];
  for (const name of GOLDEN_NAMES) {
    const sc = GOLDEN.find((s) => s.name === name)!;
    const dir = mkdtempSync(join(tmpdir(), `lma-eval-g-${name}-`));
    try {
      const root = join(dir, "proj");
      const sd = join(dir, "state");
      seedProject(root);
      mkdirSync(sd, { recursive: true });
      const res = await sc.run({ db, root, stateDir: sd });
      const outcomes = takeLastOutcomes();
      const statuses = outcomes.map(statusOf);
      const ev = outcomes.flatMap((o) => o.events);
      events.push(...ev);
      const m = metricsFromEvents(ev);
      const success = JSON.stringify(res.statuses) === JSON.stringify(sc.expect);
      results.push({
        id: `v0-g-${name}`,
        suite: "golden",
        name,
        success,
        costUsd: m.costUsd,
        promptTokens: m.promptTokens,
        cacheReadTokens: m.cacheReadTokens,
        toolCalls: m.toolCalls,
        status: statuses[statuses.length - 1]!,
        reason: statuses.join(" -> "),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { results, events };
}
