import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { INSIDE_ENV, insideReason, markInside } from "../src/core/inside.ts";
import { outsideItem } from "../src/outside/item.ts";
import { childEnv } from "../src/tools/run_cmd/env.ts";

const made: string[] = [];
const savedInside = process.env[INSIDE_ENV];

function scratch(): { base: string; state: string; other: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-inside-")));
  made.push(base);
  const state = join(base, "state");
  const other = join(base, "other");
  mkdirSync(state);
  mkdirSync(other);
  return { base, state, other };
}

beforeEach(() => {
  delete process.env[INSIDE_ENV];
});

afterEach(() => {
  if (savedInside === undefined) delete process.env[INSIDE_ENV];
  else process.env[INSIDE_ENV] = savedInside;
});

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

describe("KOICHI_INSIDE marker", () => {
  test("markInside stores the real absolute path once and keeps other entries", () => {
    const { base, state, other } = scratch();
    process.env[INSIDE_ENV] = other;
    markInside(join(base, ".", "state"));
    markInside(state);
    if (process.platform === "win32") markInside(state.toUpperCase());
    expect(process.env[INSIDE_ENV]!.split(delimiter)).toEqual([other, state]);
  });

  test("insideReason matches the same real folder and leaves others alone", () => {
    const { base, state, other } = scratch();
    expect(insideReason(state)).toBeNull();
    markInside(state);
    expect(insideReason(join(base, "other"))).toBeNull();
    expect(insideReason(join(base, ".", "state"))).toContain(state);
    if (process.platform === "win32") expect(insideReason(state.toUpperCase())).toContain(state);
    expect(insideReason(other)).toBeNull();
  });

  test("insideReason follows a link to the same folder", () => {
    const { base, state, other } = scratch();
    const link = join(base, "link");
    symlinkSync(state, link, process.platform === "win32" ? "junction" : "dir");
    markInside(link);
    expect(process.env[INSIDE_ENV]).toBe(state);
    expect(insideReason(state)).not.toBeNull();
    expect(insideReason(other)).toBeNull();
  });

  test("childEnv lets the marker through", () => {
    const value = ["one", "two"].join(delimiter);
    const env = childEnv("/tmp/project", { PATH: "/bin", [INSIDE_ENV]: value });
    expect(env[INSIDE_ENV]).toBe(value);
    expect(childEnv("/tmp/project", { PATH: "/bin" })[INSIDE_ENV]).toBeUndefined();
  });

  test("an outside item's env cannot set or refer to the marker in any letter case", () => {
    for (const name of ["KOICHI_INSIDE", "Koichi_Inside", "koichi_inside"]) {
      expect(() =>
        outsideItem("mcp-server", "s", { command: "node", env: { [name]: "x" } }, { layer: "user", definedIn: "c.json" }),
      ).toThrow();
      expect(() =>
        outsideItem("mcp-server", "s", { command: "node", env: { SAFE: `\${${name}}` } }, { layer: "user", definedIn: "c.json" }),
      ).toThrow();
    }
  });
});
