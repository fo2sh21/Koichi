import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { killProcessTree } from "../../src/tools/run_cmd/kill.ts";

export interface RepoConfig {
  url?: string;
  commit?: string;
  setup?: string[][];
  shared?: string[];
  wsSetup?: string[][];
  self?: boolean;
}

export interface RunOut {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type RunFn = (argv: string[], cwd: string) => Promise<RunOut>;

export async function realRun(argv: string[], cwd: string, timeoutMs = 600000): Promise<RunOut> {
  // Own process group on POSIX so the timeout kill reaches grandchildren (a recursive `bun test` once left ~200 orphans).
  const proc = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", detached: process.platform !== "win32" });
  const timer = setTimeout(() => {
    void killProcessTree([proc.pid]);
  }, timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return { exitCode, stdout, stderr };
}

export function graphDefaultDir(): string {
  return import.meta.dir;
}

export function harnessRootFor(graphDir: string): string {
  return join(graphDir, "..", "..");
}

export function cacheDir(graphDir: string = graphDefaultDir()): string {
  const env = process.env["KOICHI_EVAL_REPOS"];
  if (env !== undefined && env.length > 0) return env;
  return join(graphDir, ".repos");
}

export function loadRepos(graphDir: string = graphDefaultDir()): Record<string, RepoConfig> {
  const file = join(graphDir, "repos.json");
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, RepoConfig>;
}

export interface PrepareOpts {
  graphDir?: string;
  harnessRoot?: string;
  run?: RunFn;
}

export async function prepareRepo(name: string, opts: PrepareOpts = {}): Promise<{ dir: string; commit: string | null }> {
  const graphDir = opts.graphDir ?? graphDefaultDir();
  const run = opts.run ?? realRun;
  const repos = loadRepos(graphDir);
  const cfg = repos[name];
  if (cfg === undefined) throw new Error(`unknown repo ${JSON.stringify(name)}`);
  if (cfg.self === true) {
    const root = opts.harnessRoot ?? harnessRootFor(graphDir);
    if (!existsSync(join(root, "node_modules"))) {
      throw new Error(`self repo ${JSON.stringify(name)} needs node_modules in ${root}`);
    }
    return { dir: root, commit: null };
  }
  if (cfg.url === undefined || cfg.commit === undefined) throw new Error(`repo ${JSON.stringify(name)} needs url and commit`);
  const cache = cacheDir(graphDir);
  mkdirSync(cache, { recursive: true });
  const dir = join(cache, name);
  if (!existsSync(join(dir, ".git"))) {
    const clone = await run(["git", "clone", cfg.url, dir], cache);
    if (clone.exitCode !== 0) throw new Error(`git clone ${name} failed: ${clone.stderr.slice(0, 500)}`);
  }
  const present = await run(["git", "cat-file", "-e", cfg.commit], dir);
  if (present.exitCode !== 0) {
    const fetch = await run(["git", "fetch"], dir);
    if (fetch.exitCode !== 0) throw new Error(`git fetch ${name} failed: ${fetch.stderr.slice(0, 500)}`);
  }
  const checkout = await run(["git", "checkout", "--detach", cfg.commit], dir);
  if (checkout.exitCode !== 0) throw new Error(`git checkout ${cfg.commit} in ${name} failed: ${checkout.stderr.slice(0, 500)}`);
  const marker = join(dir, ".koichi-eval-setup");
  let marked = "";
  try {
    marked = readFileSync(marker, "utf8");
  } catch {
    marked = "";
  }
  if (marked !== cfg.commit) {
    for (const argv of cfg.setup ?? []) {
      const r = await run(argv, dir);
      if (r.exitCode !== 0) throw new Error(`setup ${JSON.stringify(argv)} for ${name} failed: ${r.stderr.slice(0, 500)}`);
    }
    writeFileSync(marker, cfg.commit);
  }
  return { dir, commit: cfg.commit };
}
