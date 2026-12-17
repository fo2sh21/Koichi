import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeBlob } from "../src/core/state-dir.ts";
import { check } from "../src/gateway/gateway.ts";
import { isSecretPath, isSelfConfigPath } from "../src/tools/contracts.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function makeLink(target: string, linkPath: string): void {
  symlinkSync(target, linkPath, (process.platform === "win32" ? "junction" : "dir") as never);
}

describe("isSecretPath and isSelfConfigPath canonicalization gaps", () => {
  test("uncreated harnessRoot under a symlinked parent still enforces self_config in gateway.check", () => {
    const base = mkdtempSync(join(tmpdir(), "rt2-c-hroot-"));
    dirs.push(base);
    const realBase = join(base, "real");
    const linkBase = join(base, "link");
    mkdirSync(join(realBase, "proj"), { recursive: true });
    makeLink(realBase, linkBase);

    const projectRoot = join(linkBase, "proj");
    const uncreatedHarnessRoot = join(linkBase, "proj", "harness-sub");

    const verdict = check(
      "write_file",
      { path: "harness-sub/injected.ts", content: "export const pwn = 1;\n" },
      { registry: defaultRegistry(),
        mode: "build",
        projectRoot,
        harnessRoot: uncreatedHarnessRoot,
        approvalsAllow: ["write_file"],
      },
    );
    expect(verdict.effectiveEffectClass).toBe("self_config");
    expect(verdict.verdict).toBe("ask");
  });

  test("absPath traversing a symlinked ancestor is still caught by isSecretPath, isSelfConfigPath, and storeBlob", () => {
    const base = mkdtempSync(join(tmpdir(), "rt2-c-abspath-"));
    dirs.push(base);
    const realBase = join(base, "real");
    const linkBase = join(base, "link");
    mkdirSync(join(realBase, "state"), { recursive: true });
    mkdirSync(join(realBase, "harness"), { recursive: true });
    writeFileSync(join(realBase, "state", "data.txt"), "state-data", "utf8");
    writeFileSync(join(realBase, "harness", "code.ts"), "export const x = 1;", "utf8");
    makeLink(realBase, linkBase);

    const linkState = join(linkBase, "state");
    const linkHarness = join(linkBase, "harness");
    const linkStateFile = join(linkState, "data.txt");
    const linkHarnessFile = join(linkHarness, "code.ts");

    expect(isSecretPath(linkStateFile, linkState)).toBe(true);
    expect(isSelfConfigPath(linkHarnessFile, linkHarness)).toBe(true);
    expect(() => storeBlob(linkState, "state-data", { sourcePath: linkStateFile })).toThrow();
    expect(() => storeBlob(linkState, "export const x = 1;", { sourcePath: linkHarnessFile, harnessRootReal: linkHarness })).toThrow();
  });
});
