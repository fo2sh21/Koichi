import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoldSet } from "../gold/types.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");

function walk(dir: string, skip: Set<string>): string[] {
  const out: string[] = [];
  const put = (d: string): void => {
    for (const e of readdirSync(d)) {
      if (skip.has(e)) continue;
      const full = join(d, e);
      if (statSync(full).isDirectory()) put(full);
      else out.push(full);
    }
  };
  put(dir);
  return out.sort();
}

function hashes(dir: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const f of walk(dir, new Set([".git"]))) {
    if (f.endsWith("synth-gold.json")) continue;
    const h = createHash("sha256").update(readFileSync(f)).digest("hex");
    m.set(f.slice(dir.length), h);
  }
  return m;
}

function headOf(dir: string): string {
  const p = Bun.spawnSync(["git", "-C", dir, "rev-parse", "HEAD"]);
  return String(p.stdout).trim();
}

function runSynth(out: string, files: number, seed: number): void {
  const p = Bun.spawnSync(["bun", join(ROOT, "evals/graph/synth/synth.ts"), "--out", out, "--files", String(files), "--seed", String(seed)], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(p.exitCode).toBe(0);
}

test("synth is deterministic and internally consistent", { timeout: 120000 }, () => {
  const a = mkdtempSync(join(tmpdir(), "synth-a-"));
  const b = mkdtempSync(join(tmpdir(), "synth-b-"));
  try {
    runSynth(a, 200, 7);
    runSynth(b, 200, 7);
    expect(hashes(a)).toEqual(hashes(b));
    expect(headOf(a)).toBe(headOf(b));
    const norm = (dir: string): GoldSet => {
      const s = JSON.parse(readFileSync(join(dir, "synth-gold.json"), "utf8")) as GoldSet;
      s.generatedAt = "";
      s.repo = "synth";
      return s;
    };
    expect(norm(a)).toEqual(norm(b));
    const set = JSON.parse(readFileSync(join(a, "synth-gold.json"), "utf8")) as GoldSet;
    expect(set.files.length).toBe(200);
    const tsCount = set.files.filter((f) => f.endsWith(".ts")).length;
    const pyCount = set.files.filter((f) => f.endsWith(".py")).length;
    const goCount = set.files.filter((f) => f.endsWith(".go")).length;
    expect(tsCount).toBeGreaterThan(100);
    expect(pyCount).toBeGreaterThan(5);
    expect(goCount).toBeGreaterThan(1);
    expect(set.defs.length).toBeGreaterThan(600);
    expect(new Set(set.defs.map((d) => d.name)).size).toBe(set.defs.length);
    expect(set.sampled.length).toBe(set.defs.length);
    const files = new Set(set.files);
    for (const d of set.defs) {
      expect(d.line).toBeGreaterThanOrEqual(1);
      expect(d.endLine).toBeGreaterThanOrEqual(d.line);
      expect(files.has(d.file)).toBe(true);
    }
    for (const s of set.sampled) {
      for (const r of s.refs) {
        expect(files.has(r.file)).toBe(true);
        expect(r.line).toBeGreaterThanOrEqual(1);
        expect(r.col).toBeGreaterThanOrEqual(1);
      }
    }
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});
