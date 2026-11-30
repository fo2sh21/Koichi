import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { GoldSet } from "./types.ts";
import { mulberry32, need, parseArgs, shuffled } from "./util.ts";

export interface Question {
  id: string;
  kind: "where" | "callers";
  question: string;
  symbol: { file: string; name: string; kind: string; line: number };
  gold: { file: string; line: number } | string[];
}

function displayOf(defs: { name: string; container?: string }[], name: string, container: string | undefined): string | null {
  if (defs.filter((d) => d.name === name).length === 1) return `\`${name}\``;
  if (container !== undefined && defs.filter((d) => d.name === name && d.container === container).length === 1) {
    return `\`${container}.${name}\``;
  }
  return null;
}

export function makeQuestions(set: GoldSet, n: number, seed: number): Question[] {
  const rand = mulberry32(seed);
  const where: Question[] = [];
  for (const d of set.defs) {
    if (d.local) continue;
    const disp = displayOf(set.defs, d.name, d.container);
    if (disp === null) continue;
    where.push({
      id: "",
      kind: "where",
      question: `Where is ${disp} defined?`,
      symbol: { file: d.file, name: d.name, kind: d.kind, line: d.line },
      gold: { file: d.file, line: d.line },
    });
  }
  const callers: Question[] = [];
  for (const s of set.sampled) {
    if (s.refs.length < 1 || s.refs.length > 40) continue;
    const disp = displayOf(set.defs, s.def.name, s.def.container);
    if (disp === null) continue;
    const files = [...new Set(s.refs.map((r) => r.file))].sort();
    callers.push({
      id: "",
      kind: "callers",
      question: `What references ${disp}?`,
      symbol: { file: s.def.file, name: s.def.name, kind: s.def.kind, line: s.def.line },
      gold: files,
    });
  }
  const w = shuffled(where, rand);
  const c = shuffled(callers, rand);
  const out: Question[] = [];
  for (let i = 0; i < Math.max(w.length, c.length) && out.length < n; i++) {
    if (i < w.length && out.length < n) out.push(w[i]!);
    if (i < c.length && out.length < n) out.push(c[i]!);
  }
  out.forEach((q, i) => {
    q.id = `q${i + 1}`;
  });
  return out;
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  try {
    const goldPath = resolve(need(args, "gold"));
    const out = resolve(need(args, "out"));
    const set = JSON.parse(readFileSync(goldPath, "utf8")) as GoldSet;
    const questions = makeQuestions(set, Number(args["n"] ?? "50"), Number(args["seed"] ?? "1"));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(questions, null, 2)}\n`);
    console.log(`questions=${questions.length} where=${questions.filter((q) => q.kind === "where").length} callers=${questions.filter((q) => q.kind === "callers").length} out=${out}`);
  } catch (e) {
    console.error(`questions failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
