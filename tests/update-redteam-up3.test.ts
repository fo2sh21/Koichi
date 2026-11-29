import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { downloadAsset } from "../src/runtime/update/download.ts";
import { updateTempPath } from "../src/runtime/update/command.ts";

const BYTES = new TextEncoder().encode("attacker-binary-payload!");
const DIGEST = createHash("sha256").update(BYTES).digest("hex");
const MANIFEST = {
  version: "9.9.9",
  builtAt: "2026-01-01T00:00:00.000Z",
  assets: [{ platform: "win-x64", file: "koichi-win-x64.exe", size: BYTES.byteLength, sha256: DIGEST }],
};

describe("up-3: a pre-created link at the temp path must not redirect the download", () => {
  test("victim file behind a hardlink keeps its contents", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-rt-up3-"));
    try {
      const victim = join(dir, "victim.txt");
      writeFileSync(victim, "VICTIM-ORIGINAL");
      const dest = join(dir, ".koichi-update-probe.tmp");
      linkSync(victim, dest);
      await expect(
        downloadAsset({
          url: "https://config.example/koichi-win-x64.exe",
          expectedSize: BYTES.byteLength,
          sha256: DIGEST,
          destPath: dest,
          fetchFn: async () => new Response(BYTES as unknown as BodyInit, { status: 200 }),
        }),
      ).rejects.toThrow();
      expect(readFileSync(victim).toString()).toBe("VICTIM-ORIGINAL");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
