import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mergePermissions } from "../src/gateway/permissions/config.ts";
import { DEFAULT_TABLE } from "../src/gateway/permissions/table.ts";
import { smartGate, type SmartGate } from "./smart-gate-fixture.ts";

let g: SmartGate;
beforeAll(() => {
  g = smartGate();
});
afterAll(() => g.close());

describe("request_toolset", () => {
  const args = { name: "web-test", reason: "check the page" };

  test("a known toolset needs no person in smart", () => {
    expect(g.all("request_toolset", args)).toEqual({ build: "person", smart: "allow", auto: "allow" });
  });

  test("a harness-config cell the person set still decides", () => {
    const permissions = mergePermissions(DEFAULT_TABLE, { smart: { harnessConfig: "deny" } }, undefined);
    expect(g.verdict("request_toolset", args, { smart: true, permissions })).toBe("deny");
  });

  test("an unknown toolset is refused", () => {
    expect(g.verdict("request_toolset", { ...args, name: "nope" }, { smart: true })).toBe("deny");
  });
});
