import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAX_DOWNLOAD_BYTES, downloadAsset } from "../src/runtime/update/download.ts";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "lma-update-dl-"));
  tmpRoots.push(dir);
  return dir;
}

function fakeFetch(body: Uint8Array, status = 200, headers: Record<string, string> | null = {}): (url: string) => Promise<Response> {
  return async (): Promise<Response> => {
    const base = headers === null ? {} : { "content-length": String(body.byteLength), ...headers };
    return new Response(body as unknown as BodyInit, { status, headers: base });
  };
}

const BYTES = new TextEncoder().encode("fake-binary-bytes");
const DIGEST = createHash("sha256").update(BYTES).digest("hex");

describe("downloadAsset", () => {
  test("streams to disk and verifies size and hash", async () => {
    const dir = scratch();
    const dest = join(dir, "koichi.exe");
    const res = await downloadAsset({
      url: "https://example.com/koichi.exe",
      expectedSize: BYTES.byteLength,
      sha256: DIGEST,
      destPath: dest,
      fetchFn: fakeFetch(BYTES),
    });
    expect(res).toEqual({ bytes: BYTES.byteLength });
    expect(readFileSync(dest).toString()).toBe("fake-binary-bytes");
  });

  test("rejects a hash mismatch and removes the partial file", async () => {
    const dir = scratch();
    const dest = join(dir, "koichi.exe");
    await expect(
      downloadAsset({ url: "https://example.com/k.exe", expectedSize: BYTES.byteLength, sha256: "0".repeat(64), destPath: dest, fetchFn: fakeFetch(BYTES) }),
    ).rejects.toThrow(/sha256 does not match/);
    expect(existsSync(dest)).toBe(false);
  });

  test("rejects a body larger than the manifest size", async () => {
    const dir = scratch();
    const dest = join(dir, "koichi.exe");
    const big = new Uint8Array(BYTES.byteLength + 1);
    big.set(BYTES);
    await expect(
      downloadAsset({ url: "https://example.com/k.exe", expectedSize: BYTES.byteLength, sha256: DIGEST, destPath: dest, fetchFn: fakeFetch(big, 200, null) }),
    ).rejects.toThrow(/larger than manifest size/);
    expect(existsSync(dest)).toBe(false);
  });

  test("rejects a truncated body", async () => {
    const dir = scratch();
    const dest = join(dir, "koichi.exe");
    const short = BYTES.slice(0, BYTES.byteLength - 2);
    await expect(
      downloadAsset({
        url: "https://example.com/k.exe",
        expectedSize: BYTES.byteLength,
        sha256: DIGEST,
        destPath: dest,
        fetchFn: fakeFetch(short, 200, { "content-length": String(BYTES.byteLength) }),
      }),
    ).rejects.toThrow(/manifest declares/);
    expect(existsSync(dest)).toBe(false);
  });

  test("enforces the cap even without a Content-Length header", async () => {
    const dir = scratch();
    const dest = join(dir, "koichi.exe");
    await expect(
      downloadAsset({
        url: "https://example.com/k.exe",
        expectedSize: 1_000_000,
        sha256: DIGEST,
        destPath: dest,
        maxBytes: 4,
        fetchFn: fakeFetch(BYTES, 200, null),
      }),
    ).rejects.toThrow(/exceeds the 4 byte cap/);
    expect(existsSync(dest)).toBe(false);
  });

  test("rejects HTTP errors", async () => {
    const dir = scratch();
    await expect(
      downloadAsset({ url: "https://example.com/k.exe", expectedSize: 1, sha256: DIGEST, destPath: join(dir, "k.exe"), fetchFn: fakeFetch(BYTES, 404) }),
    ).rejects.toThrow(/HTTP 404/);
  });

  test("default cap is stated and positive", () => {
    expect(DEFAULT_MAX_DOWNLOAD_BYTES).toBe(256 * 1024 * 1024);
  });
});
