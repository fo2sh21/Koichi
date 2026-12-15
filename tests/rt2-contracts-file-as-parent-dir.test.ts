import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/gateway.ts";
import { resolveInAllowedRoots } from "../src/tools/contracts.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("walkRelativeSegmentsInRoot non-directory intermediate segment", () => {
  test("resolveInAllowedRoots and gateway.check reject a path whose parent segment is an existing regular file", () => {
    const root = mkdtempSync(join(tmpdir(), "rt2-c-notdir-"));
    dirs.push(root);
    writeFileSync(join(root, "file.txt"), "hello", "utf8");

    const resolved = resolveInAllowedRoots(root, [], "file.txt/child.txt");
    expect(resolved.status).toBe("unreadable");

    const verdict = check(
      "write_file",
      { path: "file.txt/child.txt", content: "x" },
      { registry: defaultRegistry(), mode: "build", projectRoot: root },
    );
    expect(verdict.verdict).toBe("deny");
  });
});
