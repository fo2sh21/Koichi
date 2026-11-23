import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/gateway.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { ghTool } from "../src/tools/gh.ts";
import { screenGhOperands } from "../src/tools/gh-files.ts";

function setup() {
  const d = mkdtempSync(join(tmpdir(), "fs3-3-"));
  const root = join(d, "proj");
  mkdirSync(root, { recursive: true });
  mkdirSync(join(root, ".git", "hooks"), { recursive: true });
  const registry = createRegistry([ghTool]);
  return { root, registry };
}
describe("fs3-3 gh file operands respect self-config", () => {
  test("screen refuses .git/hooks download target", () => {
    const { root } = setup();
    expect(screenGhOperands(["--dir", ".git/hooks"], root, root, [], join(root, ".state"))).not.toBeNull();
  });
  test("screen refuses .github/workflows download target", () => {
    const { root } = setup();
    expect(screenGhOperands(["--dir", ".github/workflows"], root, root, [], join(root, ".state"))).not.toBeNull();
  });
  test("external_service approval does not authorize .git/hooks write", () => {
    const { root, registry } = setup();
    const v = check(
      "gh",
      { args: ["release", "download", "--dir", ".git/hooks"] },
      { mode: "build", projectRoot: root, registry, approvalsAllow: ["external_service"] },
    );
    expect(v.verdict).toBe("ask");
  });
});
