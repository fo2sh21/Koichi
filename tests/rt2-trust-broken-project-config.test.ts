import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustStorePath } from "../src/config/trust.ts";
import { APP_DIR, USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { loadCliOperatorConfig, trustCliProject } from "../src/runtime/operator-setup.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const base = mkdtempSync(join(tmpdir(), "rt2-c-trust-"));
  dirs.push(base);
  const state = join(base, "state");
  const proj = join(base, "proj");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(proj, APP_DIR), { recursive: true });
  writeFileSync(join(base, "config.json"), JSON.stringify({ instructions: "u" }), "utf8");
  return { base, state, proj };
}

describe("trustCliProject and loadOperatorConfig with invalid/rejected project config files", () => {
  test("trustCliProject does not trust a project when config.local.json is invalid and brick subsequent loads", () => {
    const prev = process.env[USER_CONFIG_ENV];
    delete process.env[USER_CONFIG_ENV];
    try {
      const { state, proj } = setup();
      writeFileSync(join(proj, APP_DIR, "config.json"), JSON.stringify({ instructions: "p" }), "utf8");
      writeFileSync(join(proj, APP_DIR, "config.local.json"), "{ broken json", "utf8");

      expect(() => trustCliProject(state, proj)).toThrow();
      expect(existsSync(trustStorePath(state))).toBe(false);
      expect(() => loadCliOperatorConfig(state, proj)).not.toThrow();
    } finally {
      if (prev !== undefined) process.env[USER_CONFIG_ENV] = prev;
    }
  });

  test("trustCliProject does not report alreadyTrusted: true when an untrusted project's config.json is invalid", () => {
    const prev = process.env[USER_CONFIG_ENV];
    delete process.env[USER_CONFIG_ENV];
    try {
      const { state, proj } = setup();
      writeFileSync(join(proj, APP_DIR, "config.json"), "{ broken json", "utf8");

      expect(() => trustCliProject(state, proj)).toThrow();
      expect(existsSync(trustStorePath(state))).toBe(false);
    } finally {
      if (prev !== undefined) process.env[USER_CONFIG_ENV] = prev;
    }
  });
});
