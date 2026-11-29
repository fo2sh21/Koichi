import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupOldExecutable, oldExePath, swapExecutable } from "../src/runtime/update/swap.ts";

const WINDOWS = process.platform === "win32";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe.skipIf(!WINDOWS)("windows running-exe rename dance", () => {
  test("swapExecutable replaces a running exe without killing it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-update-live-"));
    const exe = join(dir, "prog.exe");
    copyFileSync("C:\\Windows\\System32\\cmd.exe", exe);
    const child = spawn(exe, ["/c", "ping -n 60 127.0.0.1 >nul"], {
      windowsHide: true,
      stdio: "ignore",
    });
    try {
      await sleep(500);
      expect(child.exitCode).toBeNull();
      const download = join(dir, "prog.new.exe");
      copyFileSync("C:\\Windows\\System32\\cmd.exe", download);
      await swapExecutable({ exePath: exe, downloadedPath: download });
      expect(child.exitCode).toBeNull();
      expect(existsSync(exe)).toBe(true);
      expect(existsSync(oldExePath(exe))).toBe(true);
      expect(await cleanupOldExecutable(exe)).toBe(false);
      expect(existsSync(oldExePath(exe))).toBe(true);
      child.kill();
      await Promise.race([new Promise<void>((r) => child.on("exit", () => r())), sleep(10000)]);
      expect(await cleanupOldExecutable(exe)).toBe(true);
      expect(existsSync(oldExePath(exe))).toBe(false);
    } finally {
      child.kill();
      await Promise.race([new Promise<void>((r) => child.on("exit", () => r())), sleep(5000)]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a plain rename of a running exe succeeds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-update-live-"));
    const exe = join(dir, "prog.exe");
    copyFileSync("C:\\Windows\\System32\\cmd.exe", exe);
    const child = spawn(exe, ["/c", "ping -n 60 127.0.0.1 >nul"], {
      windowsHide: true,
      stdio: "ignore",
    });
    try {
      await sleep(500);
      expect(child.exitCode).toBeNull();
      const renamed = join(dir, "prog.old.exe");
      renameSync(exe, renamed);
      expect(existsSync(renamed)).toBe(true);
      writeFileSync(exe, "placeholder");
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill();
      await Promise.race([new Promise<void>((r) => child.on("exit", () => r())), sleep(5000)]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
