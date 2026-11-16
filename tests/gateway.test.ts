import { describe, test, expect } from "bun:test";
import { resolve } from "node:path";
import { check } from "../src/gateway/gateway.ts";

// This repo's folder (was a hardcoded machine path; same value on the dev machine).
const ROOT = resolve(import.meta.dir, "..");

describe("gateway stub", () => {
  test("allows read-tier tool with valid in-root path", () => {
    const v = check("read_file", { path: "package.json" }, { mode: "plan", projectRoot: ROOT });
    expect(v.verdict).toBe("allow");
    expect(v.reason).toBe("read-tier");
    expect(typeof v.abs).toBe("string");
  });

  test("denies unknown tool with reason", () => {
    const v = check("shell", {}, { mode: "build", projectRoot: ROOT });
    expect(v.verdict).toBe("deny");
    expect(v.reason).toContain("unknown tool");
  });

  test("denies path escaping project root", () => {
    const v = check("read_file", { path: "..\\brain\\board.md" }, { mode: "build", projectRoot: ROOT });
    expect(v.verdict).toBe("deny");
    expect(v.reason).toContain("escapes project root");
  });

  test("denies missing path and directory with distinct reasons", () => {
    const missing = check("read_file", { path: "nope.txt" }, { mode: "plan", projectRoot: ROOT });
    expect(missing.reason).toContain("not found");
    const dir = check("read_file", { path: "src" }, { mode: "plan", projectRoot: ROOT });
    expect(dir.reason).toContain("directory");
  });

  test("denies malformed args", () => {
    const v = check("read_file", { path: 42 }, { mode: "plan", projectRoot: ROOT });
    expect(v.verdict).toBe("deny");
  });
});
