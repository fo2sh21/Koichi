import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { render, type RenderOpts } from "./render.ts";
import { loadRows } from "./rows.ts";

export function resolveSources(arg: string): string[] {
  return arg.split(",").flatMap((p) => {
    if (!statSync(p).isDirectory()) return [p];
    const results = join(p, "results.jsonl");
    if (existsSync(results)) return [results];
    const files = readdirSync(p).filter((f) => f.endsWith(".jsonl")).sort().map((f) => join(p, f));
    if (files.length === 0) throw new Error(`no .jsonl files in ${p}`);
    return files;
  });
}

export function parseArgs(argv: string[]): { sources: string[]; opts: RenderOpts } {
  const opts: RenderOpts = {};
  const sources: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--arms") opts.arms = next().split(",").filter(Boolean);
    else if (a === "--seed") opts.seed = Number(next());
    else if (a === "--resamples") opts.resamples = Number(next());
    else sources.push(a);
  }
  if (sources.length === 0) throw new Error("usage: bun evals/context/report/index.ts <results.jsonl | dir>[,...] [--arms A,B] [--seed N] [--resamples N]");
  return { sources, opts };
}

if (import.meta.main) {
  const { sources, opts } = parseArgs(process.argv.slice(2));
  const files = sources.flatMap(resolveSources);
  console.log(`# a5 report: ${files.join(", ")}\n`);
  console.log(render(loadRows(files), opts));
}
