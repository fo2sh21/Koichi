import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/gateway.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function makeLink(target: string, linkPath: string): void {
  symlinkSync(target, linkPath, (process.platform === "win32" ? "junction" : "dir") as never);
}

describe("uncreated stateDir under symlinked parent", () => {
  test("uncreated stateDir under a symlinked parent still blocks write_file via isSecretPath", () => {
    const base = mkdtempSync(join(tmpdir(), "rt-d-statedir-"));
    dirs.push(base);
    const realBase = join(base, "real");
    const linkBase = join(base, "link");
    const proj = join(realBase, "proj");
    mkdirSync(proj, { recursive: true });
    makeLink(realBase, linkBase);

    const stateDir = join(linkBase, "proj", "state");
    const v = check(
      "write_file",
      { path: "state/injected.txt", content: "hello" },
      { registry: defaultRegistry(), mode: "build", projectRoot: join(linkBase, "proj"), stateDir },
    );
    expect(v.verdict).toBe("deny");
    expect(v.reason).toContain("secret");
  });
});
