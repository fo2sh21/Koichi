import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

describe("symlinked harnessRoot", () => {
  test("symlinked harnessRoot still enforces isSelfConfigPath in gateway.check", () => {
    const base = mkdtempSync(join(tmpdir(), "rt-d-hroot-"));
    dirs.push(base);
    const realHarness = join(base, "real-harness");
    const linkHarness = join(base, "link-harness");
    mkdirSync(realHarness, { recursive: true });
    writeFileSync(join(realHarness, "secret-code.ts"), "export const x = 1;\n", "utf8");
    makeLink(realHarness, linkHarness);

    const readVerdict = check(
      "read_file",
      { path: "secret-code.ts" },
      { registry: defaultRegistry(), mode: "build", projectRoot: realHarness, harnessRoot: linkHarness },
    );
    expect(readVerdict.verdict).toBe("allow");

    const writeVerdict = check(
      "write_file",
      { path: "secret-code.ts", content: "export const x = 2;\n" },
      { registry: defaultRegistry(),
        mode: "build",
        projectRoot: realHarness,
        harnessRoot: linkHarness,
        approvalsAllow: ["write_file"],
      },
    );
    expect(writeVerdict.verdict).toBe("ask");
    expect(writeVerdict.effectiveEffectClass).toBe("self_config");
  });
});
