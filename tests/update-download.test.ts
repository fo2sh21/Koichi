import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadAsset } from "../src/runtime/update/download.ts";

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

  test("rejects a truncated body", async () => {    const dir = scratch();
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

  test("stops an oversized stream with no Content-Length and removes the partial file", async () => {
    const dir = scratch();
    const dest = join(dir, "koichi.exe");
    await expect(
      downloadAsset({
        url: "https://example.com/k.exe",
        expectedSize: 4,
        sha256: DIGEST,
        destPath: dest,
        fetchFn: fakeFetch(BYTES, 200, null),
      }),
    ).rejects.toThrow(/larger than manifest size/);
    expect(existsSync(dest)).toBe(false);
  });

  test("rejects HTTP errors", async () => {
    const dir = scratch();
    await expect(
      downloadAsset({ url: "https://example.com/k.exe", expectedSize: 1, sha256: DIGEST, destPath: join(dir, "k.exe"), fetchFn: fakeFetch(BYTES, 404) }),
    ).rejects.toThrow(/HTTP 404/);
  });

  test("forwards request headers to the fetcher", async () => {
    const dir = scratch();
    const dest = join(dir, "koichi.exe");
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const res = await downloadAsset({
      url: "https://example.com/k.exe",
      expectedSize: BYTES.byteLength,
      sha256: DIGEST,
      destPath: dest,
      headers: { Accept: "application/octet-stream" },
      fetchFn: (async (url: string, init?: RequestInit): Promise<Response> => {
        seen.push({ url, init });
        return fakeFetch(BYTES)(url);
      }),
    });
    expect(res).toEqual({ bytes: BYTES.byteLength });
    expect((seen[0]?.init?.headers as Record<string, string>)["Accept"]).toBe("application/octet-stream");
  });
});
