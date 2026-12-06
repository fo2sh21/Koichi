import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { ensureScratchDir, SCRATCH_ENV_BASE } from "../src/daemon/sessions/scratch.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "wa2-scratch-del-")));
const prevEnv = process.env[SCRATCH_ENV_BASE];
process.env[SCRATCH_ENV_BASE] = join(base, "scratch");
afterAll(() => {
  if (prevEnv === undefined) delete process.env[SCRATCH_ENV_BASE];
  else process.env[SCRATCH_ENV_BASE] = prevEnv;
  rmSync(base, { recursive: true, force: true });
});

test("deleting a session removes its scratch folder and leaves others", () => {
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  const store = new SessionStore(openLog(":memory:"));
  const a = store.create({ projectRoot: root, mode: "build" }).sessionId;
  const b = store.create({ projectRoot: root, mode: "build" }).sessionId;
  const dirA = ensureScratchDir(a);
  const dirB = ensureScratchDir(b);
  writeFileSync(join(dirA, "func_test.js"), "1");
  store.delete(a);
  expect(existsSync(dirA)).toBe(false);
  expect(existsSync(dirB)).toBe(true);
});

test("deleting a session with no scratch folder still succeeds", () => {
  const root = join(base, "proj2");
  mkdirSync(root, { recursive: true });
  const store = new SessionStore(openLog(":memory:"));
  const a = store.create({ projectRoot: root, mode: "build" }).sessionId;
  expect(store.delete(a)).toBe(a);
});
