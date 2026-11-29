import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { updateTempPath } from "../src/runtime/update/command.ts";

describe("up-3: a pre-created link at the temp path must not redirect the download", () => {
  test("each update download uses a fresh unpredictable temp name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-rt-up3-"));
    try {
      const exe = join(dir, "koichi.exe");
      const first = updateTempPath(exe);
      const second = updateTempPath(exe);
      expect(basename(first)).toMatch(/^\.koichi-update-\d+-[0-9a-f]{16}\.tmp$/);
      expect(basename(second)).toMatch(/^\.koichi-update-\d+-[0-9a-f]{16}\.tmp$/);
      expect(first).not.toBe(second);
      expect(first.startsWith(dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
