import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/gateway.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-outside-ask-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  writeFileSync(join(ext, "a.txt"), "hello");
  return { root, ext };
}

describe("outside-root reads ask instead of being refused", () => {
  test("build mode list_dir outside the root asks with the outside_root scope", () => {
    const { root, ext } = setup();
    const v = check("list_dir", { path: ext }, { mode: "build", projectRoot: root });
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("outside_root");
    expect(v.autoRoot).toBeDefined();
  });

  test("build mode read_file outside the root asks", () => {
    const { root, ext } = setup();
    const v = check("read_file", { path: join(ext, "a.txt") }, { mode: "build", projectRoot: root });
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("outside_root");
  });

  test("plan mode outside reads ask too", () => {
    const { root, ext } = setup();
    const v = check("read_file", { path: join(ext, "a.txt") }, { mode: "plan", projectRoot: root });
    expect(v.verdict).toBe("ask");
  });

  test("a human approval allows the read and carries the root for the tool", () => {
    const { root, ext } = setup();
    const v = check("read_file", { path: join(ext, "a.txt") }, { mode: "build", projectRoot: root, humanApprovalId: "ap1" });
    expect(v.verdict).toBe("allow");
    expect(v.autoRoot).toBe(ext);
  });

  test("outside writes ask in build mode", () => {
    const { root, ext } = setup();
    const v = check("write_file", { path: join(ext, "b.txt"), content: "x" }, { mode: "build", projectRoot: root });
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("outside_root");
    expect(v.reason).toContain("is outside the project root");
  });

  test("the harness state dir stays denied", () => {
    const { root, ext } = setup();
    const stateDir = join(ext, "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "config.json"), "{}");
    const v = check("read_file", { path: join(stateDir, "config.json") }, { mode: "build", projectRoot: root, stateDir, humanApprovalId: "ap1" });
    expect(v.verdict).toBe("deny");
  });
});
