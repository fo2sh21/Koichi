import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoldSet } from "./types.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const FIXTURE = join(ROOT, "evals/graph/fixtures/py-small");

function hasPython(): boolean {
  for (const exe of ["python", "python3"]) {
    try {
      const p = Bun.spawnSync([exe, "--version"], { stdout: "ignore", stderr: "ignore" });
      if (p.exitCode === 0) return true;
    } catch {
      continue;
    }
  }
  return false;
}

test("py-gold matches hand gold", { timeout: 60000 }, async () => {
  if (!hasPython()) {
    console.log("skip: no python on PATH");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "pygold-"));
  try {
    const out = join(dir, "gold.json");
    const proc = Bun.spawn(
      ["bun", join(ROOT, "evals/graph/gold/py-gold.ts"), "--root", FIXTURE, "--repo", "py-small", "--commit", "hand", "--out", out],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(0);
    expect(stderr.trim()).toBe("");
    const got = JSON.parse(readFileSync(out, "utf8")) as GoldSet;
    const hand = JSON.parse(readFileSync(join(FIXTURE, "gold.json"), "utf8")) as GoldSet;
    expect(new Set(got.files)).toEqual(new Set(hand.files));
    expect(got.defs).toEqual(hand.defs);
    expect(got.sampled).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("py-gold skips syntax errors and reports them", { timeout: 60000 }, async () => {
  if (!hasPython()) {
    console.log("skip: no python on PATH");
    return;
  }
  if (!existsSync(join(FIXTURE, "gold.json"))) return;
  const dir = mkdtempSync(join(tmpdir(), "pygold-bad-"));
  try {
    const { writeFileSync, mkdirSync } = await import("node:fs");
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "sub", "ok.py"), "VALUE = 1\n");
    writeFileSync(join(dir, "sub", "bad.py"), "def broken(:\n");
    const git = Bun.spawnSync(["git", "init", "-b", "main"], { cwd: dir });
    expect(git.exitCode).toBe(0);
    Bun.spawnSync(["git", "config", "user.email", "t@example.com"], { cwd: dir });
    Bun.spawnSync(["git", "config", "user.name", "t"], { cwd: dir });
    Bun.spawnSync(["git", "add", "-A"], { cwd: dir });
    Bun.spawnSync(["git", "commit", "-m", "seed"], { cwd: dir });
    const out = join(dir, "gold.json");
    const proc = Bun.spawn(["bun", join(ROOT, "evals/graph/gold/py-gold.ts"), "--root", join(dir, "sub"), "--repo", "x", "--commit", "y", "--out", out], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(0);
    expect(stderr).toContain("bad.py");
    const got = JSON.parse(readFileSync(out, "utf8")) as GoldSet;
    expect(got.defs.map((d) => d.name)).toEqual(["VALUE"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
