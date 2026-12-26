import { expect, test } from "bun:test";
import { fillReferences, outsideItem } from "../src/outside/item.ts";

test("fillReferences ignores inherited object properties", () => {
  expect(() => fillReferences("${toString}", {})).toThrow("toString is not set");
  expect(() => fillReferences("${constructor}", {})).toThrow("constructor is not set");
  expect(fillReferences("${toString}", { toString: "ok" })).toBe("ok");
});

test("project hook refuses auto-approve job regardless of case or spaces", () => {
  for (const job of ["AUTO-APPROVE", " auto-approve ", "Auto-Approve"]) {
    expect(() =>
      outsideItem("hook", "h", { command: "node", job }, { layer: "project", definedIn: "c", projectRoot: process.cwd() }),
    ).toThrow("auto-approve");
  }
  expect(() =>
    outsideItem("hook", "h", { command: "node", job: "format" }, { layer: "project", definedIn: "c", projectRoot: process.cwd() }),
  ).not.toThrow();
});
