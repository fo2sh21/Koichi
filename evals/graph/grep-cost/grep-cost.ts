import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { estimateTokens } from "../../../src/context/measure.ts";
import type { Question } from "../gold/questions.ts";
import { need, parseArgs } from "../gold/util.ts";

export const READ_CAP_BYTES = 65536;

const RG_GLOBS = ["!node_modules/**", "!dist/**", "!build/**", "!*.d.ts", "!*.min.*"];

export function hasRg(): boolean {
  try {
    return spawnSync("rg", ["--version"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

function runRg(root: string, name: string): string {
  const args = ["-n", "--word-regexp", "-F", "-e", name, "--max-filesize", "524288"];
  for (const g of RG_GLOBS) args.push("--glob", g);
  args.push("--");
  const r = spawnSync("rg", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0 && r.status !== 1) throw new Error(`rg failed: ${String(r.stderr).slice(0, 300)}`);
  return (r.stdout as string).replace(/\r\n/g, "\n");
}

export function rgHitFiles(output: string): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const line of output.split("\n")) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    const j = line.indexOf(":", i + 1);
    if (j < 0) continue;
    if (!/^\d+$/.test(line.slice(i + 1, j))) continue;
    const f = line.slice(0, i).replace(/\\/g, "/");
    if (!seen.has(f)) {
      seen.add(f);
      files.push(f);
    }
  }
  return files;
}

export function readCapped(root: string, rel: string): string {
  const abs = join(root, rel.split("/").join(sep));
  const size = statSync(abs).size;
  const fd = openSync(abs, "r");
  try {
    const n = Math.min(size, READ_CAP_BYTES);
    const buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, 0);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export interface CostRow {
  id: string;
  kind: string;
  tokens: number;
  rgTokens: number;
  readTokens: number;
  filesRead: number;
  found?: boolean;
  recall?: number;
}

export function costQuestions(root: string, questions: Question[]): CostRow[] {
  const rows: CostRow[] = [];
  for (const q of questions) {
    const output = runRg(root, q.symbol.name);
    const rgTokens = estimateTokens(output);
    const hits = rgHitFiles(output);
    let readTokens = 0;
    let filesRead = 0;
    if (q.kind === "where") {
      const gold = q.gold as { file: string; line: number };
      let found = false;
      for (const f of hits) {
        readTokens += estimateTokens(readCapped(root, f));
        filesRead++;
        if (f === gold.file) {
          found = true;
          break;
        }
      }
      rows.push({ id: q.id, kind: q.kind, tokens: rgTokens + readTokens, rgTokens, readTokens, filesRead, found });
    } else {
      const gold = new Set(q.gold as string[]);
      for (const f of hits) {
        readTokens += estimateTokens(readCapped(root, f));
        filesRead++;
      }
      let hit = 0;
      for (const f of gold) if (hits.includes(f)) hit++;
      rows.push({ id: q.id, kind: q.kind, tokens: rgTokens + readTokens, rgTokens, readTokens, filesRead, recall: gold.size === 0 ? 1 : hit / gold.size });
    }
  }
  return rows;
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function p90(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.9 * s.length) - 1)]!;
}

if (import.meta.main) {
  try {
    if (!hasRg()) throw new Error("rg not found on PATH; install ripgrep to run grep-cost");
    const args = parseArgs(process.argv.slice(2));
    const root = resolve(need(args, "root"));
    const questions = JSON.parse(readFileSync(resolve(need(args, "questions")), "utf8")) as Question[];
    const out = resolve(need(args, "out"));
    const started = Date.now();
    const rows = costQuestions(root, questions);
    const byKind = (k: string): CostRow[] => rows.filter((r) => r.kind === k);
    const summary = {
      where: {
        n: byKind("where").length,
        medianTokens: median(byKind("where").map((r) => r.tokens)),
        p90Tokens: p90(byKind("where").map((r) => r.tokens)),
        foundRate: byKind("where").length === 0 ? 1 : byKind("where").filter((r) => r.found).length / byKind("where").length,
      },
      callers: {
        n: byKind("callers").length,
        medianTokens: median(byKind("callers").map((r) => r.tokens)),
        p90Tokens: p90(byKind("callers").map((r) => r.tokens)),
        meanRecall: byKind("callers").length === 0 ? 1 : byKind("callers").reduce((a, r) => a + (r.recall ?? 0), 0) / byKind("callers").length,
      },
    };
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify({ n: rows.length, rows, summary, ms: Date.now() - started }, null, 2)}\n`);
    console.log(`rows=${rows.length} whereMed=${summary.where.medianTokens} whereP90=${summary.where.p90Tokens} found=${summary.where.foundRate.toFixed(3)} callersMed=${summary.callers.medianTokens} callersP90=${summary.callers.p90Tokens} recall=${summary.callers.meanRecall.toFixed(3)} out=${out}`);
  } catch (e) {
    console.error(`grep-cost failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
