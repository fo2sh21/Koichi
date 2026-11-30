import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { GoldDef, GoldSet } from "./types.ts";
import { listGoldFiles, need, parseArgs } from "./util.ts";

function resolvePython(root: string, hint: string | undefined): string {
  if (hint !== undefined) return hint;
  const venvWin = join(root, ".venv", "Scripts", "python.exe");
  if (existsSync(venvWin)) return venvWin;
  const venvNix = join(root, ".venv", "bin", "python");
  if (existsSync(venvNix)) return venvNix;
  return "python";
}

export async function collectPyGold(opts: { root: string; python: string }): Promise<{ defs: GoldDef[]; files: string[]; errors: string[] }> {
  const files = listGoldFiles(opts.root, [".py"], ["*.py"], true);
  const proc = Bun.spawn([opts.python, join(import.meta.dir, "py_defs.py")], {
    cwd: opts.root,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(`${files.join("\n")}\n`);
  proc.stdin.end();
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`py_defs.py exited ${code}: ${err.slice(0, 500)}`);
  const defs: GoldDef[] = [];
  for (const line of out.split("\n")) {
    const t = line.trim();
    if (t.length === 0) continue;
    defs.push(JSON.parse(t) as GoldDef);
  }
  defs.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || (a.name < b.name ? -1 : 1)));
  const errors = err.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  return { defs, files, errors };
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  try {
    const root = resolve(need(args, "root"));
    const out = resolve(need(args, "out"));
    const python = resolvePython(root, args["python"]);
    const started = Date.now();
    const { defs, files, errors } = await collectPyGold({ root, python });
    const set: GoldSet = {
      repo: args["repo"] ?? "unknown",
      commit: args["commit"] ?? "unknown",
      language: "python",
      source: "py-ast",
      generatedAt: new Date().toISOString(),
      files,
      defs,
      sampled: [],
    };
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(set, null, 2)}\n`);
    console.log(`files=${files.length} defs=${defs.length} ms=${Date.now() - started} out=${out}`);
    for (const e of errors) console.error(`warn: ${e}`);
  } catch (e) {
    console.error(`py-gold failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
