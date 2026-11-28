import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupOldScratchDirs, ensureScratchDir, SCRATCH_TTL_MS } from "../src/daemon/sessions/scratch.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function backdate(path: string, ageMs: number): void {
  const t = new Date(Date.now() - ageMs);
  utimesSync(path, t, t);
}

describe("scratch cleanup", () => {
  test("old session folders are removed, fresh ones kept", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-scratch-clean-")));
    dirs.push(base);
    const oldDir = ensureScratchDir("old-sess", base);
    writeFileSync(join(oldDir, "probe.txt"), "stale");
    const freshDir = ensureScratchDir("fresh-sess", base);
    backdate(oldDir, SCRATCH_TTL_MS + 60_000);
    const res = cleanupOldScratchDirs(Date.now(), base);
    expect(res.removed).toBe(1);
    expect(existsSync(oldDir)).toBe(false);
    expect(existsSync(freshDir)).toBe(true);
    expect(res.kept).toBe(1);
  });

  test("nothing outside the base is touched", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-scratch-clean-")));
    dirs.push(base);
    const sibling = realpathSync(mkdtempSync(join(tmpdir(), "lma-scratch-outside-")));
    dirs.push(sibling);
    const oldInside = ensureScratchDir("old", base);
    backdate(oldInside, SCRATCH_TTL_MS + 60_000);
    backdate(sibling, SCRATCH_TTL_MS + 60_000);
    const res = cleanupOldScratchDirs(Date.now(), base);
    expect(res.removed).toBe(1);
    expect(existsSync(sibling)).toBe(true);
  });

  test("files and links directly under the base are never descended into", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-scratch-clean-")));
    dirs.push(base);
    const targetBase = realpathSync(mkdtempSync(join(tmpdir(), "lma-scratch-target-")));
    dirs.push(targetBase);
    const marker = join(base, "stray.txt");
    writeFileSync(marker, "keep");
    backdate(marker, SCRATCH_TTL_MS + 60_000);
    let link = "";
    try {
      link = join(base, "stray-link");
      symlinkSync(targetBase, link, process.platform === "win32" ? "junction" : "dir");
    } catch {
      link = "";
    }
    const res = cleanupOldScratchDirs(Date.now(), base);
    expect(res.removed).toBe(0);
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(targetBase)).toBe(true);
    if (link) expect(existsSync(link)).toBe(true);
  });

  test("a missing base is a no-op", () => {
    const res = cleanupOldScratchDirs(Date.now(), join(tmpdir(), `lma-scratch-nope-${process.pid}-${Date.now()}`));
    expect(res).toEqual({ removed: 0, kept: 0 });
  });
});
