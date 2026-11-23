import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";

function root(): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rt3-cmd-timeout-")));
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  return root;
}

describe("rt3-cmd timeout: Windows sleep form stays non-opaque", () => {
  test("timeout /t 10 /nobreak is not opaque", () => {
    const r = root();
    expect(classifyCommand("timeout /t 10 /nobreak", { projectRoot: r }).effectClass).not.toBe("opaque");
  });

  test("timeout 10 evil is opaque", () => {
    const r = root();
    expect(classifyCommand("timeout 10 evil", { projectRoot: r }).effectClass).toBe("opaque");
  });
});
