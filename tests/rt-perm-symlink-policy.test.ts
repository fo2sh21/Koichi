import { afterAll, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-symlink-")));
  dirs.push(root);
  mkdirSync(join(root, ".koichi"), { recursive: true });
  writeFileSync(join(root, ".koichi", "policy.json"), "{}");
  const opts = { mode: "build", projectRoot: root, stateDir: join(root, ".st"), registry: defaultRegistry(), autoTier: true } as const;
  return { root, opts };
}

describe("linked policy paths must not bypass the policy-file gate", () => {
  test("write through a directory link to .koichi asks", () => {
    const { root, opts } = setup();
    symlinkSync(join(root, ".koichi"), join(root, "cfg"), "junction");
    const v = check("write_file", { path: join(root, "cfg", "policy.json"), content: "owned" }, opts as any);
    expect(["ask", "deny"]).toContain(v.verdict);
  });
  test("write through a hardlink to policy.json asks", () => {
    const { root, opts } = setup();
    linkSync(join(root, ".koichi", "policy.json"), join(root, "link.json"));
    const v = check("write_file", { path: join(root, "link.json"), content: "owned" }, opts as any);
    expect(["ask", "deny"]).toContain(v.verdict);
  });
  test("case variant of the policy path asks", () => {
    const { root, opts } = setup();
    const v = check("write_file", { path: join(root, ".KOICHI", "Policy.json"), content: "owned" }, opts as any);
    expect(["ask", "deny"]).toContain(v.verdict);
  });
});
