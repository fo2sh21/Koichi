import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { smartGate, type SmartGate } from "./smart-gate-fixture.ts";

let g: SmartGate;
beforeAll(() => {
  g = smartGate();
});
afterAll(() => g.close());

describe("a command that publishes behind something riskier still counts as publishing", () => {
  for (const command of ["npx y && gh pr create", "npx y && npm publish", "sh -c \"gh pr create\"", "env A=1 npm publish"]) {
    test(command, () => {
      expect(g.cmd(command).smart).toBe("person");
    });
  }
  test("a chain with nothing outward stays with the reviewer", () => {
    expect(g.cmd("npx y && node build.js").smart).toBe("reviewer");
  });
});
