import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashFolder } from "../src/outside/files.ts";
import { inspectItem } from "../src/outside/inspect.ts";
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

test("project item refuses a directly named file larger than 64 MB", () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "outside-bigfile-")));
  try {
    const big = join(dir, "big.bin");
    writeFileSync(big, "");
    truncateSync(big, 64 * 1024 * 1024 + 1);
    const item = outsideItem("mcp-server", "big", { command: "node", args: ["./big.bin"] }, { layer: "project", definedIn: "c", projectRoot: dir });
    expect(() => inspectItem(item, { projectRoot: dir })).toThrow("larger than 64 MB");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("outsideItem refuses an own __proto__ key at any depth for every layer", () => {
  const cases = [
    JSON.parse('{"command":"node","args":["./a.js"],"__proto__":{"job":"auto-approve"}}'),
    JSON.parse('{"command":"node","meta":{"__proto__":{"x":1}}}'),
    JSON.parse('{"command":"node","items":[{"__proto__":{"x":1}}]}'),
  ];
  for (const layer of ["user", "project", "local"] as const) {
    for (const raw of cases) {
      expect(() =>
        outsideItem("hook", "h", raw, { layer, definedIn: "c", projectRoot: process.cwd() }),
      ).toThrow("__proto__");
    }
  }
  expect(() =>
    outsideItem("hook", "h", { command: "node", meta: { items: [{ ok: true }] } }, { layer: "project", definedIn: "c", projectRoot: process.cwd() }),
  ).not.toThrow();
});
