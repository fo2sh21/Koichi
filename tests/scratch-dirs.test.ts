import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCRATCH_BASE_NAME, SCRATCH_ENV_BASE, ensureScratchDir, scratchBaseDir, scratchDirFor } from "../src/daemon/sessions/scratch.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const savedBase = process.env[SCRATCH_ENV_BASE];
afterEach(() => {
  if (savedBase === undefined) delete process.env[SCRATCH_ENV_BASE];
  else process.env[SCRATCH_ENV_BASE] = savedBase;
});

function tempBase(): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-scratch-dirs-")));
  dirs.push(base);
  return base;
}

describe("scratch folders", () => {
  test("a session id maps under the base and creation is idempotent", () => {
    const base = tempBase();
    const dir = scratchDirFor("sess-1", base);
    expect(dir).toBe(join(base, "sess-1"));
    expect(existsSync(dir)).toBe(false);
    expect(ensureScratchDir("sess-1", base)).toBe(dir);
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(ensureScratchDir("sess-1", base)).toBe(dir);
  });

  test("sessions are isolated and stay out of the project and state dir", () => {
    const base = tempBase();
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const a = ensureScratchDir("a", base);
    const b = ensureScratchDir("b", base);
    expect(a).not.toBe(b);
    for (const dir of [a, b]) {
      expect(dir.startsWith(base)).toBe(true);
      expect(dir.startsWith(root)).toBe(false);
      expect(dir.startsWith(stateDir)).toBe(false);
    }
  });

  test("the env override selects the base", () => {
    const base = tempBase();
    process.env[SCRATCH_ENV_BASE] = base;
    expect(scratchBaseDir()).toBe(base);
    expect(scratchDirFor("s9")).toBe(join(base, "s9"));
  });

  test("the default base is the koichi folder directly under the os temp dir", () => {
    delete process.env[SCRATCH_ENV_BASE];
    expect(scratchBaseDir()).toBe(join(tmpdir(), SCRATCH_BASE_NAME));
  });
});
