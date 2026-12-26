import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashFolder } from "../src/outside/files.ts";
import { OutsideItemError, fillReferences, outsideItem } from "../src/outside/item.ts";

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

test("refuses KOICHI_ variable names in env", () => {
  for (const key of ["KOICHI_HOME", "koichi_state"]) {
    expect(() =>
      outsideItem("mcp-server", "s", { command: "node", env: { [key]: "1" } }, { layer: "user", definedIn: "c" }),
    ).toThrow("Koichi's own");
  }
  expect(() =>
    outsideItem("mcp-server", "s", { command: "node", env: { APP_KOICHI_MODE: "1" } }, { layer: "user", definedIn: "c" }),
  ).not.toThrow();
});

test("item settings is a deep-frozen copy", () => {
  const nested = { tags: ["a"] };
  const built = outsideItem("mcp-server", "s", { command: "node", meta: nested }, { layer: "user", definedIn: "c" });
  nested.tags.push("b");
  const meta = built.settings["meta"] as { tags: string[] };
  expect(meta.tags).toEqual(["a"]);
  expect(Object.isFrozen(meta)).toBe(true);
  expect(Object.isFrozen(meta.tags)).toBe(true);
});

test("dangling link in a folder throws OutsideItemError", () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "outside-dangling-")));
  try {
    const folder = join(dir, "skill");
    const target = join(dir, "target");
    mkdirSync(folder);
    mkdirSync(target);
    symlinkSync(target, join(folder, "broken"), "junction");
    rmSync(target, { recursive: true, force: true });
    expect(() => hashFolder(folder)).toThrow(OutsideItemError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
