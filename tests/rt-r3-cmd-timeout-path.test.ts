import { describe, expect, test } from "bun:test";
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
