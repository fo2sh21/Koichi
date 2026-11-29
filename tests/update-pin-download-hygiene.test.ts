import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadAsset } from "../src/runtime/update/download.ts";

const PAY = new TextEncoder().encode("pin-download-payload");
const DIGEST = createHash("sha256").update(PAY).digest("hex");

function okFetch(): (url: string) => Promise<Response> {
  return async () =>
    new Response(PAY as unknown as BodyInit, {
      status: 200,
      headers: { "content-length": String(PAY.byteLength) },
    });
}

describe("pin: download temp file hygiene", () => {
  test("size mismatch leaves no temp file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-rt-pin-dl-"));
    try {
      const dest = join(dir, "a.tmp");
      await expect(
        downloadAsset({ url: "http://127.0.0.1/x", expectedSize: PAY.byteLength + 5, sha256: DIGEST, destPath: dest, fetchFn: okFetch() }),
      ).rejects.toThrow();
      expect(existsSync(dest)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hash mismatch leaves no temp file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-rt-pin-dl-"));
    try {
      const dest = join(dir, "b.tmp");
      await expect(
        downloadAsset({ url: "http://127.0.0.1/x", expectedSize: PAY.byteLength, sha256: "0".repeat(64), destPath: dest, fetchFn: okFetch() }),
      ).rejects.toThrow(/sha256/);
      expect(existsSync(dest)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("content-length mismatch leaves no temp file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-rt-pin-dl-"));
    try {
      const dest = join(dir, "c.tmp");
      const clFetch = async () =>
        new Response(PAY as unknown as BodyInit, { status: 200, headers: { "content-length": "999" } });
      await expect(
        downloadAsset({ url: "http://127.0.0.1/x", expectedSize: PAY.byteLength, sha256: DIGEST, destPath: dest, fetchFn: clFetch }),
      ).rejects.toThrow();
      expect(existsSync(dest)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("mid-stream abort leaves no temp file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-rt-pin-dl-"));
    try {
      const dest = join(dir, "d.tmp");
      const abortFetch = async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("part"));
              c.error(new Error("mid-abort"));
            },
          }),
          { status: 200 },
        );
      await expect(
        downloadAsset({ url: "http://127.0.0.1/x", expectedSize: 100, sha256: DIGEST, destPath: dest, fetchFn: abortFetch }),
      ).rejects.toThrow();
      expect(existsSync(dest)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("thrown fetch leaves no temp file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-rt-pin-dl-"));
    try {
      const dest = join(dir, "e.tmp");
      await expect(
        downloadAsset({
          url: "http://127.0.0.1/x",
          expectedSize: 5,
          sha256: DIGEST,
          destPath: dest,
          fetchFn: async () => {
            throw new Error("boom");
          },
        }),
      ).rejects.toThrow(/boom/);
      expect(existsSync(dest)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("huge declared size fails closed at the stream end with no leftover", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-rt-pin-dl-"));
    try {
      const dest = join(dir, "h.tmp");
      await expect(
        downloadAsset({ url: "http://127.0.0.1/x", expectedSize: Number.MAX_SAFE_INTEGER, sha256: DIGEST, destPath: dest, fetchFn: okFetch() }),
      ).rejects.toThrow(/does not match|is \d+ bytes/);
      expect(existsSync(dest)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("EEXIST on a planted hardlink refuses and leaves the victim intact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-rt-pin-dl-"));
    try {
      writeFileSync(join(dir, "victim.txt"), "VICTIM");
      const dest = join(dir, "f.tmp");
      linkSync(join(dir, "victim.txt"), dest);
      await expect(
        downloadAsset({ url: "http://127.0.0.1/x", expectedSize: PAY.byteLength, sha256: DIGEST, destPath: dest, fetchFn: okFetch() }),
      ).rejects.toThrow(/EEXIST/);
      expect(readFileSync(join(dir, "victim.txt")).toString()).toBe("VICTIM");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
