import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { STATE_DIR_ENV } from "../src/core/app-name.ts";
import { defaultStateDir } from "../src/core/state-dir.ts";

function expectSandboxDir(val: string | undefined): string {
  expect(typeof val).toBe("string");
  expect(val!.length).toBeGreaterThan(0);
  expect(existsSync(val!)).toBe(true);
  const rel = relative(resolve(tmpdir()), resolve(val!));
  expect(rel.length).toBeGreaterThan(0);
  expect(rel.startsWith("..")).toBe(false);
  expect(isAbsolute(rel)).toBe(false);
  expect(defaultStateDir()).toBe(val!);
  return val!;
}

describe("state-sandbox preload", () => {
  const seen: string[] = [];

  test("sets STATE_DIR_ENV under tmpdir and defaultStateDir returns it", () => {
    seen.push(expectSandboxDir(process.env[STATE_DIR_ENV]));
  });

  test("assigns a fresh directory per test", () => {
    const val = expectSandboxDir(process.env[STATE_DIR_ENV]);
    expect(seen.length).toBe(1);
    expect(val).not.toBe(seen[0]);
    expect(existsSync(seen[0]!)).toBe(false);
  });
});
