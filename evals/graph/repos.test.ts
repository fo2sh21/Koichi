import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cacheDir, prepareRepo, realRun } from "./repos.ts";

function git(dir: string, args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString().slice(0, 300)}`);
}

function makeOrigin(): { dir: string; first: string } {
  const dir = mkdtempSync(join(tmpdir(), "origin-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "t@example.invalid"]);
  git(dir, ["config", "user.name", "t"]);
  writeFileSync(join(dir, "f.txt"), "one\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "first"]);
  const first = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: dir, stdout: "pipe" }).stdout.toString().trim();
  return { dir, first };
}

function makeGraph(reposJson: unknown, cache: string): string {
  const graph = mkdtempSync(join(tmpdir(), "graph-"));
  writeFileSync(join(graph, "repos.json"), JSON.stringify(reposJson));
  process.env["KOICHI_EVAL_REPOS"] = cache;
  return graph;
}

test("prepare clones, runs setup once, and skips setup when marker matches", async () => {
  const cache = mkdtempSync(join(tmpdir(), "cache-"));
  const origin = makeOrigin();
  const graph = makeGraph(
    { local: { url: origin.dir, commit: origin.first, setup: [["node", "-e", "require('fs').writeFileSync('setup-done.txt','x')"]], shared: [], wsSetup: [] } },
    cache,
  );
  try {
    const r1 = await prepareRepo("local", { graphDir: graph, run: realRun });
    expect(r1.dir).toBe(join(cache, "local"));
    expect(existsSync(join(r1.dir, "setup-done.txt"))).toBe(true);
    rmSync(join(r1.dir, "setup-done.txt"));
    const r2 = await prepareRepo("local", { graphDir: graph, run: realRun });
    expect(r2.dir).toBe(r1.dir);
    expect(existsSync(join(r1.dir, "setup-done.txt"))).toBe(false);
    expect(readFileSync(join(r1.dir, ".koichi-eval-setup"), "utf8")).toBe(origin.first);
  } finally {
    delete process.env["KOICHI_EVAL_REPOS"];
  }
});

test("prepare fetches a commit that appears later in the origin", async () => {
  const cache = mkdtempSync(join(tmpdir(), "cache-"));
  const origin = makeOrigin();
  const graph = makeGraph({ local: { url: origin.dir, commit: origin.first, setup: [], shared: [], wsSetup: [] } }, cache);
  try {
    await prepareRepo("local", { graphDir: graph, run: realRun });
    writeFileSync(join(origin.dir, "g.txt"), "two\n");
    git(origin.dir, ["add", "-A"]);
    git(origin.dir, ["commit", "-qm", "second"]);
    const second = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: origin.dir, stdout: "pipe" }).stdout.toString().trim();
    writeFileSync(join(graph, "repos.json"), JSON.stringify({ local: { url: origin.dir, commit: second, setup: [], shared: [], wsSetup: [] } }));
    const r = await prepareRepo("local", { graphDir: graph, run: realRun });
    const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: r.dir, stdout: "pipe" }).stdout.toString().trim();
    expect(head).toBe(second);
  } finally {
    delete process.env["KOICHI_EVAL_REPOS"];
  }
});

test("prepare self checks node_modules in the harness root", async () => {
  const cache = mkdtempSync(join(tmpdir(), "cache-"));
  const graph = makeGraph({ h: { self: true, shared: [], wsSetup: [] } }, cache);
  const root = mkdtempSync(join(tmpdir(), "harness-"));
  try {
    await expect(prepareRepo("h", { graphDir: graph, harnessRoot: root, run: realRun })).rejects.toThrow("node_modules");
    mkdirSync(join(root, "node_modules"), { recursive: true });
    const r = await prepareRepo("h", { graphDir: graph, harnessRoot: root, run: realRun });
    expect(r.dir).toBe(root);
    expect(r.commit).toBeNull();
  } finally {
    delete process.env["KOICHI_EVAL_REPOS"];
  }
});

test("cacheDir falls back to evals/graph/.repos", () => {
  delete process.env["KOICHI_EVAL_REPOS"];
  expect(cacheDir("/g")).toBe(join("/g", ".repos"));
});

test("realRun timeout kills grandchildren too", async () => {
  const dir = mkdtempSync(join(tmpdir(), "realrun-tree-"));
  try {
    const pidFile = join(dir, "grandchild.pid");
    const grand = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000);`;
    const parent = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grand)}], { stdio: "ignore" }); setTimeout(() => {}, 60000);`;
    await realRun([process.execPath, "-e", parent], dir, 1500);
    const pid = Number(readFileSync(pidFile, "utf8"));
    let alive = true;
    for (let i = 0; i < 20 && alive; i++) {
      try {
        process.kill(pid, 0);
        await Bun.sleep(100);
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
