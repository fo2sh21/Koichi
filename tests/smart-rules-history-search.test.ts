import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { smartGate, type SmartGate } from "./smart-gate-fixture.ts";

let g: SmartGate;
beforeAll(() => {
  g = smartGate();
});
afterAll(() => g.close());

describe("a git history search that names a protected file", () => {
  for (const command of [
    "git log --grep=.koichi/policy.json",
    "git log --grep .koichi/policy.json",
    "git log --author=.env",
    "git log --format=.env",
  ]) {
    test(`${command} runs`, () => {
      expect(g.cmd(command).smart).toBe("allow");
    });
  }
  for (const command of [
    "git log --grep=x -- .koichi/policy.json",
    "git log --grep x .koichi/policy.json",
    "git log --pretty .koichi/policy.json",
    "git show HEAD .koichi/policy.json",
    "git diff --no-index --author .koichi/policy.json",
    "grep --include=.env x",
  ]) {
    test(`${command} is refused`, () => {
      expect(g.cmd(command).smart).toBe("deny");
    });
  }
  test("git log --output= onto the policy file still asks a person", () => {
    expect(g.cmd("git log --output=.koichi/policy.json")).toEqual({ build: "person", smart: "person", auto: "person" });
  });
});
