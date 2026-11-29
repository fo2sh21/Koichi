import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupOldExecutable, oldExePath, swapExecutable } from "../src/runtime/update/swap.ts";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "lma-update-swap-"));
  tmpRoots.push(dir);
  return dir;
}

describe("swapExecutable", () => {
  test("moves the current binary aside and installs the download", async () => {
    const dir = scratch();
    const exe = join(dir, "koichi.exe");
    const dl = join(dir, "new.tmp");
    writeFileSync(exe, "old-binary");
    writeFileSync(dl, "new-binary");
    const res = await swapExecutable({ exePath: exe, downloadedPath: dl });
    expect(res.exePath).toBe(exe);
    expect(res.oldPath).toBe(oldExePath(exe));
    expect(readFileSync(exe, "utf8")).toBe("new-binary");
    expect(readFileSync(res.oldPath!, "utf8")).toBe("old-binary");
    expect(existsSync(dl)).toBe(false);
  });

  test("removes a stale old binary before swapping", async () => {
    const dir = scratch();
    const exe = join(dir, "koichi.exe");
    writeFileSync(exe, "old-binary");
    writeFileSync(oldExePath(exe), "stale");
    writeFileSync(join(dir, "new.tmp"), "new-binary");
    const res = await swapExecutable({ exePath: exe, downloadedPath: join(dir, "new.tmp") });
    expect(readFileSync(res.oldPath!, "utf8")).toBe("old-binary");
  });

  test("restores the original when the install rename fails", async () => {
    const dir = scratch();
    const exe = join(dir, "koichi.exe");
    writeFileSync(exe, "old-binary");
    await expect(
      swapExecutable({ exePath: exe, downloadedPath: join(dir, "missing.tmp") }),
    ).rejects.toThrow(/cannot install it/);
    expect(readFileSync(exe, "utf8")).toBe("old-binary");
    expect(existsSync(oldExePath(exe))).toBe(false);
  });

  test("posix reinstalls over the executable without keeping an old copy", async () => {
    const dir = scratch();
    const exe = join(dir, "koichi");
    const dl = join(dir, "new.tmp");
    writeFileSync(exe, "old-binary");
    writeFileSync(dl, "new-binary");
    const res = await swapExecutable({ exePath: exe, downloadedPath: dl, platform: "linux" });
    expect(res.oldPath).toBeNull();
    expect(readFileSync(exe, "utf8")).toBe("new-binary");
    expect(existsSync(dl)).toBe(false);
  });

  test("fails when the running binary cannot be moved aside", async () => {
    const dir = scratch();
    await expect(swapExecutable({ exePath: join(dir, "missing.exe"), downloadedPath: join(dir, "new.tmp") })).rejects.toThrow(
      /cannot move the running binary aside/,
    );
  });
});

describe("cleanupOldExecutable", () => {
  test("removes koichi.old.exe next to the executable", async () => {
    const dir = scratch();
    const exe = join(dir, "koichi.exe");
    writeFileSync(exe, "x");
    expect(await cleanupOldExecutable(exe)).toBe(false);
    writeFileSync(oldExePath(exe), "old");
    expect(await cleanupOldExecutable(exe)).toBe(true);
    expect(existsSync(oldExePath(exe))).toBe(false);
    expect(await cleanupOldExecutable(exe)).toBe(false);
  });
});
