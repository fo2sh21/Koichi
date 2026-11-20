import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOperatorConfig } from "../src/config/trust.ts";
import { APP_DIR } from "../src/core/app-name.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const base = mkdtempSync(join(tmpdir(), "rt-d-cfg-"));
  dirs.push(base);
  const state = join(base, "state");
  const proj = join(base, "proj");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(proj, APP_DIR), { recursive: true });
  const userPath = join(base, "user.json");
  writeFileSync(userPath, JSON.stringify({ instructions: "u" }), "utf8");
  return { base, state, proj, userPath };
}

describe("untrusted project config and unsafe config keys", () => {
  test("malformed untrusted project config does not crash loadOperatorConfig", () => {
    const { state, proj, userPath } = setup();
    writeFileSync(join(proj, APP_DIR, "config.json"), "{ invalid json", "utf8");
    const loaded = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(loaded.config).toEqual({ instructions: "u" });
    expect(loaded.warnings.some((w) => w.includes("invalid JSON"))).toBe(true);
  });
});
