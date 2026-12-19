import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { place } from "../evals/context/replay-lock.ts";

const failWith = (code: string) => () => {
  throw Object.assign(new Error(code), { code });
};

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "rt5-lock-busy-"));
  const temp = join(dir, "lock.tmp");
  writeFileSync(temp, "1 a");
  return { dir, temp, lock: join(dir, "lock") };
}

test("a busy link is a miss to retry, not an error", () => {
  const { dir, temp, lock } = scratch();
  try {
    for (const code of ["EBUSY", "EFAULT", "EACCES"]) expect(place(temp, lock, failWith(code))).toBe(false);
    expect(existsSync(lock)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("link unsupported still falls back to an exclusive copy", () => {
  const { dir, temp, lock } = scratch();
  try {
    expect(place(temp, lock, failWith("EPERM"))).toBe(true);
    expect(readFileSync(lock, "utf8")).toBe("1 a");
    expect(place(temp, lock, failWith("EPERM"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("other link errors still throw", () => {
  const { dir, temp, lock } = scratch();
  try {
    expect(() => place(temp, lock, failWith("ENOENT"))).toThrow("ENOENT");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
