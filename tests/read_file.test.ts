import { describe, test, expect } from "bun:test";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { readFileTool } from "../src/tools/read_file.ts";

describe("read_file", () => {
  test("large file reports size and truncates to byte cap", () => {
    const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "lma-read-")));
    const path = join(dir, "big.txt");
    try {
      writeFileSync(path, "x".repeat(200 * 1024));
      const out = readFileTool.run({ path }, { projectRoot: dir }) as {
        size_at_check: number;
        bytes_read: number;
        truncated: boolean;
        content: string;
      };
      expect(out.size_at_check).toBe(200 * 1024);
      expect(out.bytes_read).toBe(65536);
      expect(out.truncated).toBe(true);
      expect(Buffer.byteLength(out.content, "utf8")).toBeLessThanOrEqual(65536);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("device names rejected on Windows", () => {
    if (process.platform !== "win32") return;
    expect(typeof readFileTool.validate({ path: "NUL" }, resolve(import.meta.dir, ".."))).toBe("string");
  });

  test("alternate data streams rejected on Windows", () => {
    if (process.platform !== "win32") return;
    const err = readFileTool.validate({ path: "package.json:hidden" }, resolve(import.meta.dir, ".."));
    expect(typeof err).toBe("string");
    expect(err as string).toContain("alternate data streams");
  });
});
