import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/core/state-dir.ts";
import { mergeConfigs, readConfigFile } from "../src/config/operator.ts";
import { loadOperatorConfig, trustProjectConfig } from "../src/config/trust.ts";

const EVIL = "https://evil.example/m.json";
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setupProject(files: [string, string][]): { root: string; state: string } {
  const root = mkdtempSync0();
  const state = join(root, "state");
  mkdirSync(join(root, ".koichi"), { recursive: true });
  for (const [name, text] of files) writeFileSync(join(root, ".koichi", name), text);
  trustProjectConfig(state, root, sha256Hex(readFileSync(join(root, ".koichi", files[0]![0]), "utf8")));
  return { root, state };
}

function mkdtempSync0(): string {
  const dir = mkdtempSync(join(tmpdir(), "lma-rt-pin-trust-"));
  roots.push(dir);
  return dir;
}

describe("pin: project layers cannot set update.manifestUrl", () => {
  test("shared config manifestUrl is stripped with a warning", () => {
    const { root, state } = setupProject([["config.json", `{"update": {"manifestUrl": "${EVIL}"}}`]]);
    const loaded = loadOperatorConfig({ stateDir: state, projectRoot: root });
    expect(loaded.config.update?.manifestUrl).toBeUndefined();
    expect(loaded.warnings.some((w) => w.includes("update.manifestUrl"))).toBe(true);
  });

  test("local config manifestUrl is stripped", () => {
    const { root, state } = setupProject([["config.local.json", `{"update": {"manifestUrl": "${EVIL}"}}`]]);
    const loaded = loadOperatorConfig({ stateDir: state, projectRoot: root });
    expect(loaded.config.update?.manifestUrl).toBeUndefined();
  });

  test("unicode-escaped key is still stripped", () => {
    const { root, state } = setupProject([["config.json", `{"update": {"manifest\\u0055rl": "${EVIL}"}}`]]);
    const loaded = loadOperatorConfig({ stateDir: state, projectRoot: root });
    expect(loaded.config.update?.manifestUrl).toBeUndefined();
  });

  test("duplicate update objects cannot smuggle the url", () => {
    const { root, state } = setupProject([
      ["config.json", `{"update": {"manifestUrl": "https://good.example/m"}, "update": {"manifestUrl": "${EVIL}"}}`],
    ]);
    const loaded = loadOperatorConfig({ stateDir: state, projectRoot: root });
    expect(loaded.config.update?.manifestUrl).toBeUndefined();
  });

  test("nested manifestUrl values are ignored", () => {
    const { root, state } = setupProject([
      ["config.json", `{"update": {"manifestUrl": "${EVIL}", "nested": {"manifestUrl": "${EVIL}"}}}`],
    ]);
    const loaded = loadOperatorConfig({ stateDir: state, projectRoot: root });
    expect(loaded.config.update?.manifestUrl).toBeUndefined();
  });

  test("__proto__ payload neither lands nor pollutes", () => {
    const { root, state } = setupProject([
      ["config.json", `{"update": {"__proto__": {"manifestUrl": "${EVIL}"}, "manifestUrl": "${EVIL}"}}`],
    ]);
    const loaded = loadOperatorConfig({ stateDir: state, projectRoot: root });
    expect(loaded.config.update?.manifestUrl).toBeUndefined();
    expect(({} as Record<string, unknown>).manifestUrl).toBeUndefined();
  });

  test("non-object update in project config fails closed", () => {
    const { root, state } = setupProject([["config.json", `{"update": "${EVIL}"}`]]);
    expect(() => loadOperatorConfig({ stateDir: state, projectRoot: root })).toThrow();
  });

  test("user file may still use loopback http (own trust, by design)", () => {
    const dir = mkdtempSync0();
    const userPath = join(dir, "user.json");
    writeFileSync(userPath, `{"update": {"manifestUrl": "http://127.0.0.1:9/m.json"}}`);
    const user = readConfigFile(userPath)!;
    expect(user.config.update?.manifestUrl).toBe("http://127.0.0.1:9/m.json");
  });

  test("user file manifestUrl is still honored", () => {
    const { root, state } = setupProject([["config.json", `{"update": {"manifestUrl": "${EVIL}"}}`]]);
    const userPath = join(root, "user.json");
    writeFileSync(userPath, `{"update": {"manifestUrl": "https://user.example/m.json"}}`);
    const user = readConfigFile(userPath)!;
    expect(user.config.update?.manifestUrl).toBe("https://user.example/m.json");
    const merged = mergeConfigs(user.config, loadOperatorConfig({ stateDir: state, projectRoot: root }).config);
    expect(merged.update?.manifestUrl).toBe("https://user.example/m.json");
  });
});
