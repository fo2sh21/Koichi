import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { extract } from "../../src/index/extract.ts";
import { langOf } from "../../src/index/listing.ts";
import { scoreDefs } from "./gold/score.ts";
import type { GoldDef, GoldSet } from "./gold/types.ts";

const SETS: { gold: string; repo: string }[] = [
  { gold: "harness-ts", repo: "harness" },
  { gold: "nest-ts", repo: "nest" },
  { gold: "poetry-py", repo: "poetry" },
];

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function reader(repo: string, commit: string): (f: string) => string {
  const own = repo === "harness";
  const root = own ? resolve(import.meta.dir, "../..") : join(process.env.KOICHI_EVAL_REPOS ?? "", repo);
  return (f) => (own ? execFileSync("git", ["-C", root, "show", `${commit}:${f}`], { encoding: "utf8", maxBuffer: 1 << 26 }) : readFileSync(join(root, f), "utf8"));
}

function importLines(lines: string[]): Set<number> {
  const out = new Set<number>();
  for (let k = 0; k < lines.length; k++) {
    if (!/^\s*(export\s+)?import\b/.test(lines[k]!)) continue;
    let e = k;
    while (e < lines.length - 1 && !/\bfrom\s|;\s*$|require\(/.test(lines[e]!) && !/^\s*import\s+["']/.test(lines[e]!)) e++;
    for (let x = k; x <= e; x++) out.add(x + 1);
    k = e;
  }
  return out;
}

const ae = arg("ae");
if (!ae) throw new Error("usage: bun evals/graph/score-extract.ts --ae <gold dir> (KOICHI_EVAL_REPOS for nest and poetry)");
const report: Record<string, unknown> = {};
for (const set of SETS) {
  const gold = JSON.parse(readFileSync(join(ae, `${set.gold}.json`), "utf8")) as GoldSet;
  const read = reader(set.repo, gold.commit);
  const pred: GoldDef[] = [];
  const imports = new Map<string, Set<number>>();
  let errorFiles = 0;
  let ms = 0;
  for (const f of gold.files) {
    const lang = langOf(f);
    if (!lang) continue;
    const text = read(f);
    imports.set(f, importLines(text.split("\n")));
    const t0 = performance.now();
    const r = await extract(lang, text);
    ms += performance.now() - t0;
    if (r.parseErrors > 0) errorFiles++;
    for (const d of r.defs) if (!d.local) pred.push({ file: f, name: d.name, kind: d.kind, line: d.line, endLine: d.endLine, local: false });
  }
  const unnamed = (d: GoldDef) => / callback$|^<function>$|^\(Anonymous/.test(d.name) || (d.kind === "variable" && imports.get(d.file)?.has(d.line) === true);
  const named = gold.defs.filter((d) => !unnamed(d));
  const all = scoreDefs(pred, gold.defs);
  const s = scoreDefs(pred, named);
  const tally = (ds: GoldDef[]) => ds.reduce<Record<string, number>>((a, d) => ((a[d.kind] = (a[d.kind] ?? 0) + 1), a), Object.create(null));
  report[set.gold] = {
    recall: +s.recall.toFixed(3),
    precision: +s.precision.toFixed(3),
    recallAllGold: +all.recall.toFixed(3),
    excludedImportsAndCallbacks: gold.defs.length - named.length,
    kindMismatch: s.kindMismatch,
    missed: tally(s.missed),
    extra: tally(s.extra),
    filesWithParseErrors: errorFiles,
    parseMs: Math.round(ms),
  };
}
console.log(JSON.stringify(report, null, 1));
