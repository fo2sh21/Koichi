import { describe, expect, test } from "bun:test";
import { BINARY_FILE, BINARY_PLATFORM, buildManifestObject } from "./build-binary.ts";
import { KOICHI_VERSION } from "../src/runtime/version.ts";

describe("buildManifestObject", () => {
  test("matches the required dist/manifest.json format", () => {
    const manifest = buildManifestObject({
      version: KOICHI_VERSION,
      builtAt: "2026-01-01T00:00:00.000Z",
      file: BINARY_FILE,
      size: 123,
      sha256: "ab".repeat(32),
    });
    expect(manifest).toEqual({
      version: KOICHI_VERSION,
      builtAt: "2026-01-01T00:00:00.000Z",
      assets: [{ platform: BINARY_PLATFORM, file: "koichi-win-x64.exe", size: 123, sha256: "ab".repeat(32) }],
    });
    expect(manifest.assets).toHaveLength(1);
    expect(manifest.assets[0]!.platform).toBe("win-x64");
  });
});
