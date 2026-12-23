import { afterAll, beforeAll, expect, test } from "bun:test";
import { mergePermissions } from "../src/gateway/permissions/config.ts";
import { DEFAULT_TABLE } from "../src/gateway/permissions/table.ts";
import { smartGate, type SmartGate } from "./smart-gate-fixture.ts";

let g: SmartGate;
beforeAll(() => {
  g = smartGate();
});
afterAll(() => g.close());

const fetchArgs = { url: "https://example.com/" };

test("a web fetch is allowed in every running mode", () => {
  expect(g.all("web_fetch", fetchArgs)).toEqual({ build: "allow", smart: "allow", auto: "allow" });
});

for (const [value, answer] of [
  ["review", "reviewer"],
  ["deny", "deny"],
] as const) {
  test(`a network cell the person set to ${value} still decides web fetch in smart`, () => {
    const permissions = mergePermissions(DEFAULT_TABLE, { smart: { network: value } }, undefined);
    expect(g.verdict("web_fetch", fetchArgs, { smart: true, permissions })).toBe(answer);
  });
}

test("a command that uses the network still goes to the reviewer", () => {
  expect(g.cmd("curl https://example.com").smart).toBe("reviewer");
});
