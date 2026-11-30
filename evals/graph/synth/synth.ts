import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { GoldDef, GoldRef, GoldSet, GoldSymbol } from "../gold/types.ts";
import { mulberry32, need, parseArgs } from "../gold/util.ts";

interface FilePlan {
  rel: string;
  lang: "ts" | "py" | "go";
  defs: { name: string; kind: string }[];
}

interface CallSite {
  target: string;
  file: string;
  line: number;
  col: number;
}

interface Gen {
  text: string;
  defs: GoldDef[];
  calls: CallSite[];
}

const DIRS = ["pkg", "core", "util", "svc", "api", "lib", "mod", "app", "db", "net"];

function pad(n: number): string {
  return String(n).padStart(6, "0");
}

function relImport(fromDir: string, target: string): string {
  let r = relative(fromDir, target).split(sep).join("/");
  if (r.endsWith(".ts")) r = r.slice(0, -3);
  if (!r.startsWith(".")) r = `./${r}`;
  return r;
}

export function planRepo(count: number, seed: number): FilePlan[] {
  const rand = mulberry32(seed);
  // Shared pool of nested dirs: real repos share directories (~100 files/dir),
  // and sharing keeps the tree-object count (hence `git commit` time) small.
  // Pool is built first from the same stream so output stays seed-deterministic.
  const l1 = 25;
  const l2per = 6;
  const l3per = 4;
  const pool: string[] = [];
  for (let a = 0; a < l1; a++) {
    const d1 = `${DIRS[a % DIRS.length]}${a}`;
    pool.push(d1);
    for (let b = 0; b < l2per; b++) {
      const d2 = `${d1}/${DIRS[(a + b) % DIRS.length]}${b}`;
      pool.push(d2);
      for (let c = 0; c < l3per; c++) {
        pool.push(`${d2}/${DIRS[(a + b + c) % DIRS.length]}${c}`);
      }
    }
  }
  const plans: FilePlan[] = [];
  for (let i = 0; i < count; i++) {
    const dir = pool[Math.floor(rand() * pool.length)]!;
    const r = rand();
    const lang = r < 0.85 ? "ts" : r < 0.95 ? "py" : "go";
    const ext = lang === "ts" ? "ts" : lang === "py" ? "py" : "go";
    const rel = `${dir}/f${pad(i)}.${ext}`;
    const ndefs = 3 + Math.floor(rand() * 6);
    const defs: { name: string; kind: string }[] = [];
    for (let j = 0; j < ndefs; j++) {
      if (lang === "go") defs.push({ name: `Fn${i}_${j}`, kind: "function" });
      else if (j % 3 === 0) defs.push({ name: `fn${i}_${j}`, kind: "function" });
      else if (j % 3 === 1) defs.push({ name: `Cl${i}_${j}`, kind: "class" });
      else defs.push({ name: `C${i}_${j}`, kind: "constant" });
    }
    plans.push({ rel, lang, defs });
  }
  return plans;
}

function callFor(kind: string, name: string): string {
  if (kind === "class") return `new ${name}(x).run(x)`;
  if (kind === "constant") return `${name} + x`;
  return `${name}(x)`;
}

export function genTs(plan: FilePlan, idx: number, plans: FilePlan[], rand: () => number, tsIdx?: number[]): Gen {
  const lines: string[] = [];
  const defs: GoldDef[] = [];
  const calls: CallSite[] = [];
  const peers = tsIdx ?? plans.map((p, i) => (p.lang === "ts" && i !== idx ? i : -1)).filter((i) => i >= 0);
  const usages: string[] = [];
  const seen = new Set<string>();
  const nimp = 1 + Math.floor(rand() * 5);
  for (let k = 0; k < nimp && peers.length > 0; k++) {
    const t = peers[Math.floor(rand() * peers.length)]!;
    if (t === idx) continue;
    const names = plans[t]!.defs.filter((d) => !seen.has(d.name)).slice(0, 2);
    if (names.length === 0) continue;
    for (const d of names) {
      seen.add(d.name);
      usages.push(callFor(d.kind, d.name));
    }
    const fromDir = dirname(plan.rel);
    lines.push(`import { ${names.map((d) => d.name).join(", ")} } from "${relImport(fromDir === "." ? "" : fromDir, plans[t]!.rel)}";`);
  }
  const use = (j: number): string => (usages.length === 0 ? "x" : usages[j % usages.length]!);
  let j = 0;
  for (const d of plan.defs) {
    if (d.kind === "function") {
      const start = lines.length + 1;
      const expr = use(j++);
      lines.push(`export function ${d.name}(x: number): number {`, `  return ${expr} + ${j};`, `}`);
      const body = lines[start]!;
      calls.push({ target: exprName(expr), file: plan.rel, line: start + 1, col: body.indexOf(exprName(expr)) + 1 });
      defs.push({ file: plan.rel, name: d.name, kind: "function", line: start, endLine: start + 2, local: false });
    } else if (d.kind === "class") {
      const start = lines.length + 1;
      const expr = use(j++);
      lines.push(`export class ${d.name} {`, `  run(x: number): number {`, `    return ${expr} + ${j};`, `  }`, `}`);
      const body = lines[start + 1]!;
      calls.push({ target: exprName(expr), file: plan.rel, line: start + 2, col: body.indexOf(exprName(expr)) + 1 });
      defs.push({ file: plan.rel, name: d.name, kind: "class", line: start, endLine: start + 4, local: false });
    } else {
      lines.push(`export const ${d.name}: number = ${(idx * 31 + j * 7) % 1000};`);
      defs.push({ file: plan.rel, name: d.name, kind: "constant", line: lines.length, endLine: lines.length, local: false });
      j++;
    }
  }
  return { text: `${lines.join("\n")}\n`, defs, calls };
}

function exprName(expr: string): string {
  const m = /(?:new )?([A-Za-z_][A-Za-z0-9_]*)/.exec(expr);
  return m?.[1] ?? expr;
}

export function genPy(plan: FilePlan, idx: number, plans: FilePlan[], rand: () => number, pyIdx?: number[]): Gen {
  const lines: string[] = [];
  const defs: GoldDef[] = [];
  const calls: CallSite[] = [];
  const peers = pyIdx ?? plans.map((p, i) => (p.lang === "py" && i !== idx ? i : -1)).filter((i) => i >= 0);
  const usages: string[] = [];
  const seen = new Set<string>();
  const nimp = 1 + Math.floor(rand() * 5);
  for (let k = 0; k < nimp && peers.length > 0; k++) {
    const t = peers[Math.floor(rand() * peers.length)]!;
    if (t === idx) continue;
    const names = plans[t]!.defs.filter((d) => !seen.has(d.name)).slice(0, 2);
    if (names.length === 0) continue;
    for (const d of names) {
      seen.add(d.name);
      usages.push(callFor(d.kind, d.name));
    }
    lines.push(`from ${basename(plans[t]!.rel, ".py")} import ${names.map((d) => d.name).join(", ")}`);
  }
  const use = (j: number): string => (usages.length === 0 ? "x" : usages[j % usages.length]!);
  let j = 0;
  for (const d of plan.defs) {
    if (d.kind === "function") {
      const start = lines.length + 1;
      const expr = use(j++);
      lines.push(`def ${d.name}(x):`, `    return ${expr} + ${j}`);
      const body = lines[start]!;
      calls.push({ target: exprName(expr), file: plan.rel, line: start + 1, col: body.indexOf(exprName(expr)) + 1 });
      defs.push({ file: plan.rel, name: d.name, kind: "function", line: start, endLine: start + 1, local: false });
    } else if (d.kind === "class") {
      const start = lines.length + 1;
      const expr = use(j++);
      lines.push(`class ${d.name}:`, `    def run(self, x):`, `        return ${expr} + ${j}`);
      const body = lines[start + 1]!;
      calls.push({ target: exprName(expr), file: plan.rel, line: start + 2, col: body.indexOf(exprName(expr)) + 1 });
      defs.push({ file: plan.rel, name: d.name, kind: "class", line: start, endLine: start + 2, local: false });
    } else {
      lines.push(`${d.name} = ${(idx * 31 + j * 7) % 1000}`);
      defs.push({ file: plan.rel, name: d.name, kind: "constant", line: lines.length, endLine: lines.length, local: false });
      j++;
    }
  }
  return { text: `${lines.join("\n")}\n`, defs, calls };
}

export function genGo(plan: FilePlan, idx: number): Gen {
  const lines: string[] = [`package gen`, ``];
  const defs: GoldDef[] = [];
  const calls: CallSite[] = [];
  const fns = plan.defs.map((d) => d.name);
  fns.forEach((name, j) => {
    const next = fns[(j + 1) % fns.length]!;
    const start = lines.length + 1;
    lines.push(`func ${name}(x int) int {`, `\treturn ${next}(x) + x + ${idx % 100};`, `}`);
    const body = lines[start]!;
    calls.push({ target: next, file: plan.rel, line: start + 1, col: body.indexOf(next) + 1 });
    defs.push({ file: plan.rel, name, kind: "function", line: start, endLine: start + 2, local: false });
  });
  return { text: `${lines.join("\n")}\n`, defs, calls };
}

function git(cwd: string, args: string[]): void {
  // fsyncObjectFiles=false: durability does not matter for a throwaway fixture repo,
  // and fsyncing 20k loose objects costs minutes on Windows. Does not affect hashes.
  // gc.auto=0: the 20k blobs exceed gc.auto's threshold and commit would otherwise
  // trigger a full repack+prune inline. Also hash-neutral.
  const full = ["-c", "core.autocrlf=false", "-c", "core.safecrlf=false", "-c", "core.fsyncObjectFiles=false", "-c", "gc.auto=0", ...args];
  const p = spawnSync("git", full, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (p.status !== 0) {
    const err = String(p.stderr ?? p.stdout ?? p.error ?? "unknown");
    throw new Error(`git ${args.join(" ")} failed: ${err.trim().slice(-300)}`);
  }
}

function writeRel(out: string, rel: string, text: string): void {
  mkdirSync(join(out, dirname(rel)), { recursive: true });
  writeFileSync(join(out, rel.split("/").join(sep)), text);
}

function extendToLines(text: string, rel: string, idx: number, defs: GoldDef[], want: number): string {
  const lines = text.split("\n");
  let k = 0;
  while (lines.length < want) {
    const name = `big${idx}_${k}`;
    lines.push(`export function ${name}(x: number): number {`, `  return x + ${k};`, `}`);
    const start = lines.length - 2;
    defs.push({ file: rel, name, kind: "function", line: start, endLine: start + 2, local: false });
    k++;
  }
  return `${lines.join("\n")}\n`;
}

export function buildSynth(out: string, count: number, seed: number): { set: GoldSet; ms: number; msGen: number; msGit: number } {
  const started = Date.now();
  const rand = mulberry32(seed ^ 0x9e3779b9);
  const plans = planRepo(count, seed);
  const byName = new Map<string, GoldDef>();
  const callsByTarget = new Map<string, GoldRef[]>();
  const pending: { plan: FilePlan; gen: Gen }[] = [];
  const bigIdx = new Set(plans.map((p, i) => (p.lang === "ts" ? i : -1)).filter((i) => i >= 0).slice(0, 3));
  const tsIdx = plans.map((p, i) => (p.lang === "ts" ? i : -1)).filter((i) => i >= 0);
  const pyIdx = plans.map((p, i) => (p.lang === "py" ? i : -1)).filter((i) => i >= 0);
  plans.forEach((plan, i) => {
    const gen = plan.lang === "ts" ? genTs(plan, i, plans, rand, tsIdx) : plan.lang === "py" ? genPy(plan, i, plans, rand, pyIdx) : genGo(plan, i);
    if (bigIdx.has(i)) gen.text = extendToLines(gen.text, plan.rel, i, gen.defs, 5000);
    pending.push({ plan, gen });
  });
  for (const { plan, gen } of pending) {
    writeRel(out, plan.rel, gen.text);
    for (const d of gen.defs) byName.set(d.name, d);
  }
  for (const { gen } of pending) {
    for (const c of gen.calls) {
      const list = callsByTarget.get(c.target) ?? [];
      list.push({ file: c.file, line: c.line, col: c.col });
      callsByTarget.set(c.target, list);
    }
  }
  for (let m = 0; m < 3; m++) {
    writeRel(out, `min${m}.min.js`, `export var m${m}="${"x".repeat(210000)}";\n`);
  }
  writeRel(out, ".gitignore", "node_modules/\ndist/\n");
  writeRel(out, "node_modules/fake/index.js", "export function fake() {\n  return 1;\n}\n");
  writeRel(out, "dist/bundle.js", "export const bundled = 1;\n");
  const msGen = Date.now() - started;
  const gitStarted = Date.now();
  git(out, ["init", "-b", "main"]);
  git(out, ["config", "user.email", "synth@example.com"]);
  git(out, ["config", "user.name", "synth"]);
  git(out, ["add", "-A"]);
  const fixed = { GIT_AUTHOR_DATE: "2020-01-01T00:00:00+00:00", GIT_COMMITTER_DATE: "2020-01-01T00:00:00+00:00" };
  const cp = spawnSync("git", ["commit", "-m", "synth seed"], { cwd: out, encoding: "utf8", env: { ...process.env, ...fixed } });
  if (cp.status !== 0) throw new Error(`git commit failed: ${String(cp.stderr).slice(0, 300)}`);
  const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: out, encoding: "utf8" });
  const commit = String(sha.stdout).trim();
  const sampled: GoldSymbol[] = [...byName.values()].map((d) => ({ def: d, refs: callsByTarget.get(d.name) ?? [] }));
  const set: GoldSet = {
    repo: basename(resolve(out)),
    commit,
    language: "mixed",
    source: "synth",
    generatedAt: new Date().toISOString(),
    files: plans.map((p) => p.rel),
    defs: [...byName.values()],
    sampled,
  };
  writeFileSync(join(out, "synth-gold.json"), `${JSON.stringify(set, null, 2)}\n`);
  const ms = Date.now() - started;
  return { set, ms, msGen, msGit: Date.now() - gitStarted };
}

if (import.meta.main) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const out = resolve(need(args, "out"));
    const { set, ms, msGen, msGit } = buildSynth(out, Number(args["files"] ?? "20000"), Number(args["seed"] ?? "1"));
    const size = set.defs.length;
    console.log(`files=${set.files.length} defs=${size} refs=${set.sampled.reduce((n, s) => n + s.refs.length, 0)} ms=${ms} msGen=${msGen} msGit=${msGit} out=${out}`);
  } catch (e) {
    console.error(`synth failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
