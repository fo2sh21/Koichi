import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutsideApprovals, outsideApprovalsPath } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";

let base: string;
let proj: string;
let stateDir: string;
let fakeBin: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "outside-pkg-url-")));
  proj = join(base, "proj");
  stateDir = join(base, "state");
  fakeBin = join(base, "bin");
  mkdirSync(proj, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, "stub.js"), "// stub");
  const ext = process.platform === "win32" ? ".cmd" : "";
  const content = process.platform === "win32"
    ? `@echo off\nnode "%~dp0\\stub.js" %*\n`
    : `#!/bin/sh\nexit 0\n`;
  writeFileSync(join(fakeBin, `npx${ext}`), content, { mode: 0o755 });
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

test("replaces userinfo and query string with ellipsis in pins and warnings while hashing the full URL", () => {
  const user = ["pkg", "user", "111"].join("-");
  const pass = ["pkg", "pass", "222"].join("-");
  const query = ["sig", "333"].join("=");
  const url1 = `https://${user}:${pass}@example.invalid/pkg.tgz?${query}`;
  const url2 = `https://${user}:other@example.invalid/pkg.tgz?${query}`;

  const item1 = outsideItem("mcp-server", "url-pkg", { command: "npx", args: ["-y", url1] }, { layer: "user", definedIn: "config.json" });
  const item2 = outsideItem("mcp-server", "url-pkg", { command: "npx", args: ["-y", url2] }, { layer: "user", definedIn: "config.json" });
  const seen1 = inspectItem(item1, { projectRoot: proj, env: { PATH: fakeBin } });
  const seen2 = inspectItem(item2, { projectRoot: proj, env: { PATH: fakeBin } });

  expect(seen1.hash).not.toBe(seen2.hash);
  expect(seen1.pins).toEqual(["package https://…@example.invalid/pkg.tgz?…"]);
  expect(seen1.warnings[0]).toContain("https://…@example.invalid/pkg.tgz?…");
  for (const text of [...seen1.pins, ...seen1.warnings]) {
    expect(text).not.toContain(user);
    expect(text).not.toContain(pass);
    expect(text).not.toContain(query);
  }

  const store = new OutsideApprovals(stateDir);
  store.approve(item1, seen1, { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] });
  const disk = readFileSync(outsideApprovalsPath(stateDir), "utf8");
  expect(disk).not.toContain(user);
  expect(disk).not.toContain(pass);
  expect(disk).not.toContain(query);

  const plainUrl = "https://example.invalid/pkg.tgz";
  const plainItem = outsideItem("mcp-server", "plain-url", { command: "npx", args: ["-y", plainUrl] }, { layer: "user", definedIn: "config.json" });
  expect(inspectItem(plainItem, { projectRoot: proj, env: { PATH: fakeBin } }).pins).toEqual([`package ${plainUrl}`]);
});
