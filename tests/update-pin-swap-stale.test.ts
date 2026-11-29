import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupOldExecutable, oldExePath, swapExecutable } from "../src/runtime/update/swap.ts";

function scratch(): { dir: string; exe: string } {
  const dir = mkdtempSync(join(tmpdir(), "lma-rt-pin-swap-"));
  const exe = join(dir, "koichi.exe");
  writeFileSync(exe, "ORIGINAL-EXE");
  return { dir, exe };
}

describe("pin: stale koichi.old.exe handling", () => {
  test("planted hardlink at the old path is consumed without harming the victim", async () => {
    const { dir, exe } = scratch();
    try {
      writeFileSync(join(dir, "victim.txt"), "VICTIM");
      linkSync(join(dir, "victim.txt"), oldExePath(exe));
      expect(lstatSync(oldExePath(exe)).isFile()).toBe(true);
      writeFileSync(join(dir, "new.exe"), "NEW-BIN");
      await swapExecutable({ exePath: exe, downloadedPath: join(dir, "new.exe") });
      expect(readFileSync(exe).toString()).toBe("NEW-BIN");
      expect(readFileSync(join(dir, "victim.txt")).toString()).toBe("VICTIM");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("junction at the old path fails closed with the exe untouched", async () => {
    const r = spawnSync("cmd.exe", ["/c", "mklink"], { encoding: "utf8" });
    if (r.status !== 0 && r.status !== 1) return;
    const { dir, exe } = scratch();
    try {
      const j = spawnSync("cmd.exe", ["/c", "mklink", "/J", oldExePath(exe), dir], { encoding: "utf8" });
      if (j.status !== 0) return;
      expect(statSync(oldExePath(exe)).isDirectory()).toBe(true);
      writeFileSync(join(dir, "new.exe"), "NEW-BIN");
      await expect(swapExecutable({ exePath: exe, downloadedPath: join(dir, "new.exe") })).rejects.toThrow(
        /not a regular file/,
      );
      expect(readFileSync(exe).toString()).toBe("ORIGINAL-EXE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("directory at the old path fails closed with the exe untouched", async () => {
    const { dir, exe } = scratch();
    try {
      mkdirSync(oldExePath(exe));
      writeFileSync(join(dir, "new.exe"), "NEW-BIN");
      await expect(swapExecutable({ exePath: exe, downloadedPath: join(dir, "new.exe") })).rejects.toThrow(
        /not a regular file.*remove it/s,
      );
      expect(readFileSync(exe).toString()).toBe("ORIGINAL-EXE");
      expect(lstatSync(oldExePath(exe)).isDirectory()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cleanupOldExecutable never follows links: hardlink, junction and dir cases", async () => {
    const { dir, exe } = scratch();
    try {
      expect(await cleanupOldExecutable(exe)).toBe(false);
      mkdirSync(join(dir, "real"));
      writeFileSync(join(dir, "real", "keep.txt"), "KEEP");
      writeFileSync(join(dir, "victim.txt"), "VICTIM");
      linkSync(join(dir, "victim.txt"), oldExePath(exe));
      expect(await cleanupOldExecutable(exe)).toBe(true);
      expect(readFileSync(join(dir, "victim.txt")).toString()).toBe("VICTIM");
      const j = spawnSync("cmd.exe", ["/c", "mklink", "/J", oldExePath(exe), join(dir, "real")], { encoding: "utf8" });
      if (j.status === 0) {
        expect(await cleanupOldExecutable(exe)).toBe(true);
        expect(readFileSync(join(dir, "real", "keep.txt")).toString()).toBe("KEEP");
      }
      mkdirSync(oldExePath(exe));
      expect(await cleanupOldExecutable(exe)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
