import { describe, expect, test } from "bun:test";
import { parseManifest } from "../src/runtime/update/manifest.ts";

function manifestWith(file: string): unknown {
  return {
    version: "1.2.3",
    builtAt: "2026-01-01T00:00:00.000Z",
    assets: [{ platform: "win-x64", file, size: 8, sha256: "a".repeat(64) }],
  };
}

describe("up-4: asset file names must not escape the manifest directory", () => {
  test('"." is rejected as an asset file', () => {
    expect(() => parseManifest(manifestWith("."))).toThrow(/plain file name/);
  });

  test('".." is rejected as an asset file', () => {
    expect(() => parseManifest(manifestWith(".."))).toThrow(/plain file name/);
  });
});
