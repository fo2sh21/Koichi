import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeConfigs, readConfigFile } from "../src/config/operator.ts";

function writeConfig(body: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "lma-update-config-"));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(body), "utf8");
  return path;
}

describe("update.manifestUrl operator config", () => {
  test("parses a valid manifest url", () => {
    const path = writeConfig({ update: { manifestUrl: "https://example.com/manifest.json" } });
    try {
      const got = readConfigFile(path);
      expect(got?.config.update).toEqual({ manifestUrl: "https://example.com/manifest.json" });
      expect(got?.warnings).toEqual([]);
    } finally {
      rmSync(join(path, ".."), { recursive: true, force: true });
    }
  });

  test("absent update section stays absent", () => {
    const path = writeConfig({ provider: "anthropic" });
    try {
      const got = readConfigFile(path);
      expect(got?.config.update).toBeUndefined();
    } finally {
      rmSync(join(path, ".."), { recursive: true, force: true });
    }
  });

  test("rejects a non-object update section", () => {
    const path = writeConfig({ update: "https://example.com/manifest.json" });
    try {
      expect(() => readConfigFile(path)).toThrow(/update must be an object/);
    } finally {
      rmSync(join(path, ".."), { recursive: true, force: true });
    }
  });

  test("rejects empty and non-url manifest values", () => {
    for (const manifestUrl of ["", "  ", 42, "not a url"]) {
      const path = writeConfig({ update: { manifestUrl } });
      try {
        expect(() => readConfigFile(path)).toThrow(/update\.manifestUrl/);
      } finally {
        rmSync(join(path, ".."), { recursive: true, force: true });
      }
    }
  });

  test("warns on unknown update keys and drops them", () => {
    const path = writeConfig({ update: { manifestUrl: "https://example.com/m.json", channel: "beta" } });
    try {
      const got = readConfigFile(path);
      expect(got?.config.update).toEqual({ manifestUrl: "https://example.com/m.json" });
      expect(got?.warnings).toEqual([`operator config ${path}: unknown key "update.channel" ignored`]);
    } finally {
      rmSync(join(path, ".."), { recursive: true, force: true });
    }
  });

  test("mergeConfigs lets later layers override the manifest url", () => {
    expect(mergeConfigs(null, null)).toEqual({});
    expect(
      mergeConfigs(
        { update: { manifestUrl: "https://a.example/m.json" } },
        { update: { manifestUrl: "https://b.example/m.json" } },
      ),
    ).toEqual({ update: { manifestUrl: "https://b.example/m.json" } });
    expect(mergeConfigs({ update: { manifestUrl: "https://a.example/m.json" } }, {})).toEqual({
      update: { manifestUrl: "https://a.example/m.json" },
    });
  });
});
