import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearDir, moveIntoPlace } from "../evals/context/replay-workspace.ts";

const err = (code: string, msg: string): Error => Object.assign(new Error(msg), { code });

test("clearDir retries a transient EFAULT then succeeds", () => {
  let calls = 0;
  const sleeps: number[] = [];
  clearDir(
    "fake-dir",
    5000,
    () => {
      calls++;
      if (calls === 1) throw err("EFAULT", "EFAULT: bad address in system call argument, rm 'lock'");
    },
    (ms) => sleeps.push(ms),
  );
  expect(calls).toBe(2);
  expect(sleeps).toEqual([1000]);
});

test("moveIntoPlace retries EPERM and succeeds", () => {
  const root = mkdtempSync(join(tmpdir(), "rt5-move-retry-"));
  try {
    const src = join(root, "src");
    const dest = join(root, "dest");
    mkdirSync(src);
    writeFileSync(join(src, "file.txt"), "hi");
    let calls = 0;
    const sleeps: number[] = [];
    moveIntoPlace(
      src,
      dest,
      (s, d) => {
        calls++;
        if (calls <= 2) throw err("EPERM", "EPERM: operation not permitted");
        renameSync(s, d);
      },
      (ms) => sleeps.push(ms),
    );
    expect(calls).toBe(3);
    expect(sleeps).toEqual([1000, 1000]);
    expect(existsSync(src)).toBe(false);
    expect(existsSync(join(dest, "file.txt"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("moveIntoPlace removes source and rethrows the original error when rename always fails", () => {
  const root = mkdtempSync(join(tmpdir(), "rt5-move-fail-"));
  const realNow = Date.now;
  let now = realNow();
  try {
    const src = join(root, "src");
    const dest = join(root, "dest");
    mkdirSync(src);
    writeFileSync(join(src, "file.txt"), "hi");
    const original = err("EPERM", "EPERM: original rename failure");
    let calls = 0;
    Date.now = () => now;
    let caught: unknown = null;
    try {
      moveIntoPlace(
        src,
        dest,
        () => {
          calls++;
          throw original;
        },
        (ms) => {
          now += ms;
        },
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(original);
    expect(calls).toBeGreaterThan(1);
    expect(existsSync(src)).toBe(false);
    expect(existsSync(dest)).toBe(false);
  } finally {
    Date.now = realNow;
    rmSync(root, { recursive: true, force: true });
  }
});
