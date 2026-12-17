import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearDir } from "../evals/context/replay-workspace.ts";

const busy = (): Error => Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });

test("a busy folder is retried until it frees", () => {
  let calls = 0;
  clearDir("x", 10_000, () => {
    if (++calls < 4) throw busy();
  }, () => undefined);
  expect(calls).toBe(4);
});

test("gives up after the wait and rethrows; other errors throw at once", () => {
  expect(() => clearDir("x", 0, () => { throw busy(); }, () => undefined)).toThrow("EBUSY");
  let calls = 0;
  expect(() => clearDir("x", 10_000, () => { calls++; throw Object.assign(new Error("EINVAL"), { code: "EINVAL" }); }, () => undefined)).toThrow("EINVAL");
  expect(calls).toBe(1);
});

test("waits out a real child holding the folder as its cwd", () => {
  const ws = mkdtempSync(join(tmpdir(), "koichi-clear-"));
  spawn(process.execPath, ["-e", "setTimeout(()=>{},2500)"], { cwd: ws, stdio: "ignore" });
  Bun.sleepSync(800);
  clearDir(ws, 20_000);
  expect(existsSync(ws)).toBe(false);
}, 30_000);
