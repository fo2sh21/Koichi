import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readCalibratedProfile, writeCalibratedProfile } from "../../src/calibrate/profile-store.ts";
import { containedIn } from "../../src/tools/contracts.ts";

const tempDirs: string[] = [];

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cal-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("calibrated profile store", () => {
  test("round trips a profile under <stateDir>/profiles/<provider>/<model>.json with package version", () => {
    const stateDir = makeStateDir();
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dir, "..", "..", "package.json"), "utf8")) as { version: string };

    const writtenPath = writeCalibratedProfile(stateDir, "ollama", "qwen2.5-coder", {
      baseUrl: "http://127.0.0.1:11434/v1",
      probedAt: "2026-11-19T12:00:00.000Z",
      fields: { maxTokensField: "max_tokens" },
      observed: { maxTokensField: "max_tokens" },
      results: { "max-tokens": { status: "pass", observed: { maxTokensField: "max_tokens" } } },
    });

    expect(writtenPath).toBe(resolve(stateDir, "profiles", "ollama", "qwen2.5-coder.json"));
    const readBack = readCalibratedProfile(stateDir, "ollama", "qwen2.5-coder");
    expect(readBack).toEqual({
      version: 1,
      hypothesis: true,
      provider: "ollama",
      model: "qwen2.5-coder",
      baseUrl: "http://127.0.0.1:11434/v1",
      harnessVersion: pkg.version,
      probedAt: "2026-11-19T12:00:00.000Z",
      fields: { maxTokensField: "max_tokens" },
      observed: { maxTokensField: "max_tokens" },
      results: { "max-tokens": { status: "pass", observed: { maxTokensField: "max_tokens" } } },
    });
  });

  test("blocks path escape for /, :, and .. in provider or model names", () => {
    const stateDir = makeStateDir();
    const profilesRoot = resolve(stateDir, "profiles");
    const cases: Array<[string, string]> = [
      ["../outside", "../../escape:model"],
      ["..", "."],
      ["org/sub:1", "vendor/model:latest"],
      ["..\\win", "foo..bar."],
    ];

    for (const [provider, model] of cases) {
      const path = writeCalibratedProfile(stateDir, provider, model, {
        baseUrl: "http://localhost:8080/v1",
        probedAt: "2026-11-19T12:00:00.000Z",
        fields: {},
        observed: {},
        results: {},
      });
      expect(containedIn(profilesRoot, path)).toBe(true);
      expect(dirname(dirname(path))).toBe(profilesRoot);
      expect(readCalibratedProfile(stateDir, provider, model)?.model).toBe(model);
    }
  });

  test("never writes apiKey or headers even if passed on input", () => {
    const stateDir = makeStateDir();
    const secretMarker = "fake-bearer-never-write";
    const extraInput = {
      baseUrl: "http://localhost:8080/v1",
      probedAt: "2026-11-19T12:00:00.000Z",
      fields: {},
      observed: {},
      results: {},
      apiKey: secretMarker,
      headers: { Authorization: `Bearer ${secretMarker}` },
    };

    const path = writeCalibratedProfile(stateDir, "local", "m1", extraInput);
    const raw = readFileSync(path, "utf8");
    expect(raw).not.toContain(secretMarker);
    expect(raw).not.toContain("apiKey");
    expect(raw).not.toContain("Authorization");
    expect(raw).not.toContain("headers");
  });

  test("returns null for missing file without warning, warns on malformed, and returns null on wrong version", () => {
    const stateDir = makeStateDir();
    const warnings: string[] = [];

    expect(readCalibratedProfile(stateDir, "missing", "m1", { warn: (m) => warnings.push(m) })).toBeNull();
    expect(warnings).toEqual([]);

    const badJsonPath = resolve(stateDir, "profiles", "local", "bad-json.json");
    mkdirSync(dirname(badJsonPath), { recursive: true });
    writeFileSync(badJsonPath, "{ not valid json", "utf8");
    expect(readCalibratedProfile(stateDir, "local", "bad-json", (m) => warnings.push(m))).toBeNull();
    expect(warnings).toHaveLength(1);

    const badShapePath = resolve(stateDir, "profiles", "local", "bad-shape.json");
    writeFileSync(badShapePath, JSON.stringify({ version: 1, provider: "local" }), "utf8");
    expect(readCalibratedProfile(stateDir, "local", "bad-shape", (m) => warnings.push(m))).toBeNull();
    expect(warnings).toHaveLength(2);

    const wrongVersionPath = resolve(stateDir, "profiles", "local", "v2.json");
    writeFileSync(
      wrongVersionPath,
      JSON.stringify({
        version: 2,
        hypothesis: true,
        provider: "local",
        model: "v2",
        baseUrl: "http://localhost:8080/v1",
        harnessVersion: "0.0.0",
        probedAt: "2026-11-19T12:00:00.000Z",
        fields: {},
        observed: {},
        results: {},
      }),
      "utf8",
    );
    expect(readCalibratedProfile(stateDir, "local", "v2", (m) => warnings.push(m))).toBeNull();
    expect(warnings).toHaveLength(2);
  });
});
