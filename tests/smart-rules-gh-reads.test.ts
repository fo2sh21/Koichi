import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isGhRead } from "../src/tools/gh-read.ts";
import { smartGate, type SmartGate } from "./smart-gate-fixture.ts";

let g: SmartGate;
beforeAll(() => {
  g = smartGate();
});
afterAll(() => g.close());

describe("gh inside a command", () => {
  for (const command of ["gh pr view 1", "gh run list", "gh pr view 1 -R x/y", "gh api user", "gh auth status"]) {
    test(`${command} is a read the reviewer may answer`, () => {
      expect(g.cmd(command)).toEqual({ build: "person", smart: "reviewer", auto: "allow" });
    });
  }
  for (const command of [
    "gh pr create",
    "gh -R x/y pr view 1",
    "gh api -X POST repos/x/y/issues",
    "gh auth token",
    "gh auth status -t",
    "gh auth status --show-token",
    "gh pr view 1 && gh pr create",
  ]) {
    test(`${command} asks a person`, () => {
      expect(g.cmd(command)).toEqual({ build: "person", smart: "person", auto: "allow" });
    });
  }
});

test("gh api with flags packed behind -i is not a read", () => {
  expect(isGhRead(["api", "-i", "user"])).toBe(true);
  expect(isGhRead(["api", "-iXDELETE", "repos/x/y"])).toBe(false);
  expect(isGhRead(["api", "-if", "a=b", "repos/x/y/issues"])).toBe(false);
});
