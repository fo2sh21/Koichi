import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_DIR, USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { trustProjectConfig, trustStorePath } from "../src/config/trust.ts";
import { isFolderTrusted, trustFolder, trustedFoldersPath } from "../src/config/folder-trust.ts";
import { trustCliProject } from "../src/runtime/operator-setup.ts";

const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "folder-trust-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeConfig(projectRoot: string, text: string, name = "config.json"): void {
  mkdirSync(join(projectRoot, APP_DIR), { recursive: true });
  writeFileSync(join(projectRoot, APP_DIR, name), text, "utf8");
}

describe("folder trust", () => {
  test("a fresh folder is not trusted and trusting it records its real path", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    expect(isFolderTrusted(state, project)).toBe(false);

    trustFolder(state, project);
    expect(isFolderTrusted(state, project)).toBe(true);
    expect(isFolderTrusted(state, join(base, "other"))).toBe(false);
    const stored = JSON.parse(readFileSync(trustedFoldersPath(state), "utf8")) as Record<string, unknown>;
    expect(stored[realpathSync(project)]).toBe(true);
  });

  test("a link to a trusted folder resolves to the same real path", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    const link = join(base, "link");
    mkdirSync(project, { recursive: true });
    symlinkSync(project, link, (process.platform === "win32" ? "junction" : "dir") as never);
    trustFolder(state, link);
    expect(isFolderTrusted(state, project)).toBe(true);
  });

  test("a trusted config counts until the config changes", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    const text = JSON.stringify({ instructions: "p" });
    writeConfig(project, text);
    trustProjectConfig(state, project, sha256Hex(text));
    expect(isFolderTrusted(state, project)).toBe(true);

    writeConfig(project, JSON.stringify({ instructions: "changed" }));
    expect(isFolderTrusted(state, project)).toBe(false);
  });

  test("a trusted local config counts and an untrusted config value does not", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    const text = JSON.stringify({ instructions: "local" });
    writeConfig(project, text, "config.local.json");
    trustProjectConfig(state, project, sha256Hex(text));
    expect(isFolderTrusted(state, project)).toBe(true);

    const bad = tempDir();
    mkdirSync(join(state), { recursive: true });
    writeFileSync(trustStorePath(state), JSON.stringify({ [realpathSync(bad)]: false }), "utf8");
    expect(isFolderTrusted(state, bad)).toBe(false);
  });

  test("a trusted folder stays trusted after its config changes", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    const text = JSON.stringify({ instructions: "p" });
    writeConfig(project, text);
    trustProjectConfig(state, project, sha256Hex(text));
    trustFolder(state, project);
    expect(isFolderTrusted(state, project)).toBe(true);
    writeConfig(project, JSON.stringify({ instructions: "other" }));
    expect(isFolderTrusted(state, project)).toBe(true);
  });

  test("a dropped folder value of false does not trust", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(project, { recursive: true });
    mkdirSync(state, { recursive: true });
    writeFileSync(trustedFoldersPath(state), JSON.stringify({ [realpathSync(project)]: false }), "utf8");
    expect(isFolderTrusted(state, project)).toBe(false);
  });

  test("a damaged folder store is not trusted and is not overwritten", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(state, { recursive: true });
    mkdirSync(project, { recursive: true });
    for (const damaged of ["{broken", "[]", "null"]) {
      writeFileSync(trustedFoldersPath(state), damaged, "utf8");
      expect(isFolderTrusted(state, project)).toBe(false);
      let message = "";
      try {
        trustFolder(state, project);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain("damaged");
      expect(readFileSync(trustedFoldersPath(state), "utf8")).toBe(damaged);
    }
  });

  test("a damaged config trust store does not crash and a folder entry still trusts", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(state, { recursive: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(trustStorePath(state), "not json", "utf8");
    expect(isFolderTrusted(state, project)).toBe(false);
    trustFolder(state, project);
    expect(isFolderTrusted(state, project)).toBe(true);
  });
});

describe("trust command folder trust", () => {
  test("trusting a folder with no config records the folder and changes nothing else", () => {
    const saved = process.env[USER_CONFIG_ENV];
    try {
      delete process.env[USER_CONFIG_ENV];
      const base = tempDir();
      const state = join(base, "state");
      const project = join(base, "project");
      mkdirSync(project, { recursive: true });
      expect(trustCliProject(state, project)).toEqual({ trusted: [], alreadyTrusted: false });
      expect(isFolderTrusted(state, project)).toBe(true);
      expect(trustCliProject(state, project)).toEqual({ trusted: [], alreadyTrusted: true });
    } finally {
      if (saved === undefined) delete process.env[USER_CONFIG_ENV];
      else process.env[USER_CONFIG_ENV] = saved;
    }
  });

  test("trusting a project with config trusts both the config and the folder", () => {
    const saved = process.env[USER_CONFIG_ENV];
    try {
      delete process.env[USER_CONFIG_ENV];
      const base = tempDir();
      const state = join(base, "state");
      const project = join(base, "project");
      writeConfig(project, JSON.stringify({ instructions: "p" }));
      expect(trustCliProject(state, project)).toEqual({
        trusted: [join(project, APP_DIR, "config.json")],
        alreadyTrusted: false,
      });
      expect(isFolderTrusted(state, project)).toBe(true);
      expect(trustCliProject(state, project)).toEqual({ trusted: [], alreadyTrusted: true });
    } finally {
      if (saved === undefined) delete process.env[USER_CONFIG_ENV];
      else process.env[USER_CONFIG_ENV] = saved;
    }
  });

  test("a damaged folder store makes the trust command fail without overwriting it", () => {
    const saved = process.env[USER_CONFIG_ENV];
    try {
      delete process.env[USER_CONFIG_ENV];
      const base = tempDir();
      const state = join(base, "state");
      const project = join(base, "project");
      mkdirSync(state, { recursive: true });
      mkdirSync(project, { recursive: true });
      writeFileSync(trustedFoldersPath(state), "damaged text", "utf8");
      expect(() => trustCliProject(state, project)).toThrow(/damaged/);
      expect(readFileSync(trustedFoldersPath(state), "utf8")).toBe("damaged text");
    } finally {
      if (saved === undefined) delete process.env[USER_CONFIG_ENV];
      else process.env[USER_CONFIG_ENV] = saved;
    }
  });
});
