import { defaultRegistry } from "../src/tools/registry.ts";
import { describe, test, expect } from "bun:test";
import { resolve } from "node:path";
import { check } from "../src/gateway/gateway.ts";

const ROOT = resolve(import.meta.dir, "..");

describe("gateway stub", () => {
  test("allows read-tier tool with valid in-root path", () => {
    const v = check("read_file", { path: "package.json" }, { registry: defaultRegistry(), mode: "plan", projectRoot: ROOT });
    expect(v.verdict).toBe("allow");
    expect(v.reason).toBe("read-tier");
    expect(typeof v.abs).toBe("string");
  });

  test("denies unknown tool with reason", () => {
    const v = check("shell", {}, { registry: defaultRegistry(), mode: "build", projectRoot: ROOT });
    expect(v.verdict).toBe("deny");
    expect(v.reason).toContain("unknown tool");
  });

  test("denies path escaping project root", () => {
    const v = check("read_file", { path: "..\\brain\\board.md" }, { registry: defaultRegistry(), mode: "build", projectRoot: ROOT });
    expect(v.verdict).toBe("deny");
    expect(v.reason).toContain("escapes project root");
  });

  test("denies missing path and directory with distinct reasons", () => {
    const missing = check("read_file", { path: "nope.txt" }, { registry: defaultRegistry(), mode: "plan", projectRoot: ROOT });
    expect(missing.reason).toContain("not found");
    const dir = check("read_file", { path: "src" }, { registry: defaultRegistry(), mode: "plan", projectRoot: ROOT });
    expect(dir.reason).toContain("directory");
  });

  test("denies malformed args", () => {
    const v = check("read_file", { path: 42 }, { registry: defaultRegistry(), mode: "plan", projectRoot: ROOT });
    expect(v.verdict).toBe("deny");
  });
});
