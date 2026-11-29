import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { oldExePath, swapExecutable } from "../src/runtime/update/swap.ts";

describe("up-5: a stale koichi.old.exe directory must not wedge the update", () => {
  test("swap refuses and leaves the original binary intact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-rt-up5-"));
    try {
      const exe = join(dir, "koichi.exe");
      writeFileSync(exe, "ORIGINAL-EXE");
      const dl = join(dir, "new.tmp");
      writeFileSync(dl, "NEW-BINARY");
      mkdirSync(oldExePath(exe));
      await expect(swapExecutable({ exePath: exe, downloadedPath: dl })).rejects.toThrow(/remove it/);
      expect(readFileSync(exe).toString()).toBe("ORIGINAL-EXE");
      expect(existsSync(oldExePath(exe))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
