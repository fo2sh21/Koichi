import { describe, expect, test } from "bun:test";
import {
  compareSemver,
  currentPlatform,
  GITHUB_MANIFEST_ASSET,
  GITHUB_RELEASES_URL,
  parseManifest,
  pickAsset,
  resolveManifest,
} from "../src/runtime/update/manifest.ts";

const MANIFEST = {
  version: "1.2.3",
  builtAt: "2026-01-01T00:00:00.000Z",
  assets: [{ platform: "win-x64", file: "koichi-win-x64.exe", size: 8, sha256: "a".repeat(64) }],
};

describe("compareSemver", () => {
  test("orders major, minor, patch numerically", () => {
    expect(compareSemver("1.2.3", "1.2.3")).toBe(0);
    expect(compareSemver("1.2.4", "1.2.3")).toBe(1);
    expect(compareSemver("1.2.3", "1.2.4")).toBe(-1);
    expect(compareSemver("2.0.0", "10.0.0")).toBe(-1);
    expect(compareSemver("1.10.0", "1.9.9")).toBe(1);
  });

  test("release beats prerelease", () => {
    expect(compareSemver("1.0.0", "1.0.0-rc.1")).toBe(1);
    expect(compareSemver("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(compareSemver("1.0.0-a", "1.0.0-b")).toBe(-1);
  });

  test("rejects invalid versions", () => {
    for (const bad of ["", "1.2", "v1.2.3", "1.2.3.4", "a.b.c"]) {
      expect(() => compareSemver(bad, "1.2.3")).toThrow(/invalid semver/);
      expect(() => compareSemver("1.2.3", bad)).toThrow(/invalid semver/);
    }
  });
});

describe("parseManifest", () => {
  test("accepts a valid manifest", () => {
    expect(parseManifest(MANIFEST)).toEqual(MANIFEST);
  });

  test("rejects malformed manifests", () => {
    expect(() => parseManifest(null)).toThrow(/must be a JSON object/);
    expect(() => parseManifest({ ...MANIFEST, version: "x" })).toThrow(/invalid semver/);
    expect(() => parseManifest({ ...MANIFEST, assets: [] })).toThrow(/non-empty array/);
    expect(() => parseManifest({ ...MANIFEST, assets: [{ platform: "win-x64", file: "a/b.exe", size: 1, sha256: "b".repeat(64) }] })).toThrow(
      /plain file name/,
    );
    expect(() => parseManifest({ ...MANIFEST, assets: [{ platform: "win-x64", file: "a.exe", size: 0, sha256: "b".repeat(64) }] })).toThrow(
      /positive integer/,
    );
    expect(() => parseManifest({ ...MANIFEST, assets: [{ platform: "win-x64", file: "a.exe", size: 1, sha256: "zzz" }] })).toThrow(
      /64 hex/,
    );
  });

  test("pickAsset selects the platform or throws", () => {
    const manifest = parseManifest(MANIFEST);
    expect(pickAsset(manifest, "win-x64").file).toBe("koichi-win-x64.exe");
    expect(() => pickAsset(manifest, "linux-x64")).toThrow(/no asset for platform linux-x64/);
  });
});

describe("currentPlatform", () => {
  test("matches the host or throws", () => {
    if (process.platform === "win32" && process.arch === "x64") {
      expect(currentPlatform()).toBe("win-x64");
    } else {
      expect(() => currentPlatform()).toThrow(/not supported/);
    }
  });
});

describe("resolveManifest", () => {
  test("flag beats config beats github", async () => {
    const seen: string[] = [];
    const fetchJson = async (url: string): Promise<unknown> => {
      seen.push(url);
      if (url === "https://flag.example/manifest.json") return MANIFEST;
      if (url === "https://config.example/manifest.json") return { ...MANIFEST, version: "9.9.9" };
      throw new Error(`unexpected fetch: ${url}`);
    };
    const viaFlag = await resolveManifest({ flagUrl: "https://flag.example/manifest.json", configUrl: "https://config.example/manifest.json", fetchJson });
    expect(viaFlag.source).toBe("flag");
    expect(viaFlag.manifest.version).toBe("1.2.3");
    expect(viaFlag.assetBaseUrl).toBe("https://flag.example/");
    expect(seen).toEqual(["https://flag.example/manifest.json"]);

    const viaConfig = await resolveManifest({ configUrl: "https://config.example/manifest.json", fetchJson });
    expect(viaConfig.source).toBe("config");
    expect(viaConfig.manifest.version).toBe("9.9.9");
  });

  test("github fallback downloads the manifest asset from the latest release", async () => {
    const manifestUrl = "https://github.example/download/v2/manifest.json";
    const fetchJson = async (url: string): Promise<unknown> => {
      if (url === GITHUB_RELEASES_URL) {
        return { tag_name: "v2.0.0", assets: [{ name: "other.txt", browser_download_url: "https://github.example/other.txt" }, { name: GITHUB_MANIFEST_ASSET, browser_download_url: manifestUrl }] };
      }
      if (url === manifestUrl) return { ...MANIFEST, version: "2.0.0" };
      throw new Error(`unexpected fetch: ${url}`);
    };
    const resolved = await resolveManifest({ fetchJson });
    expect(resolved.source).toBe("github");
    expect(resolved.manifest.version).toBe("2.0.0");
    expect(resolved.manifestUrl).toBe(manifestUrl);
    expect(resolved.assetBaseUrl).toBe("https://github.example/download/v2/");
  });

  test("github fallback errors when the release has no manifest asset", async () => {
    const fetchJson = async (): Promise<unknown> => ({ tag_name: "v2.0.0", assets: [] });
    await expect(resolveManifest({ fetchJson })).rejects.toThrow(/no manifest\.json asset/);
  });

  test("propagates fetch and parse failures", async () => {
    await expect(resolveManifest({ flagUrl: "https://x.example/m.json", fetchJson: async () => { throw new Error("boom"); } })).rejects.toThrow(
      /boom/,
    );
    await expect(
      resolveManifest({ flagUrl: "https://x.example/m.json", fetchJson: async () => ({ nope: true }) }),
    ).rejects.toThrow(/release manifest/);
  });
});
