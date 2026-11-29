import { describe, expect, test } from "bun:test";
import { compareSemver, parseManifest, pickAsset } from "../src/runtime/update/manifest.ts";

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "1.2.3",
    builtAt: "2026-01-01T00:00:00.000Z",
    assets: [{ platform: "win-x64", file: "a.exe", size: 10, sha256: "0".repeat(64) }],
    ...overrides,
  };
}

describe("pin: manifest parse rejects bad shapes", () => {
  test("negative, float and zero sizes throw", () => {
    for (const size of [-5, 1.5, 0]) {
      expect(() =>
        parseManifest(manifest({ assets: [{ platform: "win-x64", file: "a.exe", size, sha256: "0".repeat(64) }] })),
      ).toThrow(/positive integer/);
    }
  });

  test("short, whitespace-padded and non-hex digests throw", () => {
    for (const sha256 of ["abc", ` ${"0".repeat(64)}`, "g".repeat(64)]) {
      expect(() =>
        parseManifest(manifest({ assets: [{ platform: "win-x64", file: "a.exe", size: 10, sha256 }] })),
      ).toThrow(/64 hex/);
    }
  });

  test("uppercase digest is accepted and normalized to lowercase", () => {
    const parsed = parseManifest(
      manifest({ assets: [{ platform: "win-x64", file: "a.exe", size: 10, sha256: "A".repeat(64) }] }),
    );
    expect(parsed.assets[0]!.sha256).toBe("a".repeat(64));
  });

  test("duplicate platform entries resolve deterministically to the first", () => {
    const parsed = parseManifest(
      manifest({
        assets: [
          { platform: "win-x64", file: "first.exe", size: 10, sha256: "0".repeat(64) },
          { platform: "win-x64", file: "second.exe", size: 10, sha256: "1".repeat(64) },
        ],
      }),
    );
    expect(pickAsset(parsed, "win-x64").file).toBe("first.exe");
  });

  test("unknown fields are ignored without changing the parsed result", () => {
    const parsed = parseManifest({ ...manifest(), extra: { x: 1 } });
    expect(parsed.version).toBe("1.2.3");
    expect(parsed.assets).toHaveLength(1);
  });

  test("bad versions throw, prereleases parse but never install over a release", () => {
    for (const version of ["banana", "", "1.0", "1.0.0-"]) {
      expect(() => parseManifest(manifest({ version }))).toThrow();
    }
    expect(() => parseManifest(manifest({ version: "1.0.0-rc.1" }))).not.toThrow();
    expect(compareSemver("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(compareSemver("9.9.9", "1.0.0")).toBe(1);
    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
  });

  test("dot segments and separators are still rejected as file names", () => {
    for (const file of [".", "..", "a/b.exe", "a\\b.exe", "../x.exe", ""]) {
      expect(() =>
        parseManifest(manifest({ assets: [{ platform: "win-x64", file, size: 10, sha256: "0".repeat(64) }] })),
      ).toThrow(/plain file name|non-empty string/);
    }
  });
});
