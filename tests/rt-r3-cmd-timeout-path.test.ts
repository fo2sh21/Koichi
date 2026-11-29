import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import { classifyStage } from "../src/tools/run_cmd/table";

describe("timeout sleep exception", () => {
  test("a slash path operand is still opaque", () => {
    expect(classifyStage(["timeout", "10", "/bin/evil"]).effectClass).toBe("opaque");
    expect(classifyStage(["timeout", "/usr/bin/evil"]).effectClass).toBe("opaque");
  });
  test("windows sleep forms stay non-opaque", () => {
    expect(classifyStage(["timeout", "/T", "5", "/NOBREAK"]).effectClass).not.toBe("opaque");
  });
  test("rg --pre is opaque even with a write flag", () => {
    expect(classifyStage(["rg", "--prefix=x", "--pre", "evil", "p"]).effectClass).toBe("opaque");
  });
});

describe("rt-r3-cmd-timeout-win", () => {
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
  });
});
