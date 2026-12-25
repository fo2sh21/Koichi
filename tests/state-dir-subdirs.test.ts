import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { acquireWorkspaceLease } from "../src/core/lease.ts";
import { ensureStateSubdir, storeBlob, writeManifest } from "../src/core/state-dir.ts";

let base: string;
let state: string;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "koichi-subdir-")));
  state = join(base, "state");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

test("a subdirectory is created on demand and returned as a canonical path", () => {
  const dir = ensureStateSubdir(state, "locks", "runs");
  expect(dir).toBe(join(state, "locks", "runs"));
  expect(realpathSync.native(dir)).toBe(dir);
  expect(existsSync(join(state, "blobs"))).toBe(false);
});

test("a linked subdirectory is refused by the writers that use it", () => {
  const outside = join(base, "outside");
  mkdirSync(outside);
  mkdirSync(state);
  for (const name of ["blobs", "manifests", "locks"]) symlinkSync(outside, join(state, name), "junction");
  expect(() => storeBlob(state, Buffer.from("x"))).toThrow("not a regular directory");
  expect(() => writeManifest(state, {} as never)).toThrow("not a regular directory");
  expect(() => ensureStateSubdir(state, "locks", "runs")).toThrow("not a regular directory");
});

function leaseWithMutex(ageMs: number) {
  const project = join(base, "project");
  mkdirSync(project);
  const mutex = join(ensureStateSubdir(state, "locks"), "locks.mutex");
  writeFileSync(mutex, "");
  const at = new Date(Date.now() - ageMs);
  utimesSync(mutex, at, at);
  const db = openLog(":memory:");
  startRun(db, "r");
  try {
    acquireWorkspaceLease(db, "r", [project], { stateDir: state });
    return existsSync(mutex);
  } finally {
    db.close();
  }
}

test("an unreadable mutex left from before this boot is taken over", () => {
  expect(leaseWithMutex(400 * 24 * 3600 * 1000)).toBe(false);
});

test("an unreadable mutex from this boot is never taken over", () => {
  expect(() => leaseWithMutex(0)).toThrow("timed out acquiring locks.mutex");
});
