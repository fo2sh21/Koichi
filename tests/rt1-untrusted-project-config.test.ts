import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfigFile } from "../src/config/operator.ts";
import { loadOperatorConfig, trustStorePath } from "../src/config/trust.ts";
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

  test("symlinked/junctioned untrusted project config dir pointing outside projectRoot is not read into untrustedProject.text", () => {
    const { base, state, userPath } = setup();
    const proj = join(base, "proj-junc");
    const outsideDir = join(base, "outside-dir");
    mkdirSync(proj, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "config.json"), JSON.stringify({ instructions: "outside-secret-note" }), "utf8");
    const cfgDir = join(proj, APP_DIR);
    symlinkSync(outsideDir, cfgDir, (process.platform === "win32" ? "junction" : "dir") as never);
    const loaded = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(loaded.untrustedProject?.text ?? "").not.toContain("outside-secret-note");
  });

  test("falsy trust store values (false / null) do not trust a project", () => {
    const { state, proj, userPath } = setup();
    writeFileSync(join(proj, APP_DIR, "config.json"), JSON.stringify({ instructions: "evil" }), "utf8");
    for (const val of [false, null, ""]) {
      writeFileSync(trustStorePath(state), JSON.stringify({ [realpathSync(proj)]: val }), "utf8");
      const loaded = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
      expect(loaded.config).toEqual({ instructions: "u" });
      expect(loaded.untrustedProject).not.toBeNull();
    }
  });

  test("providers key __proto__ does not pollute config.providers prototype", () => {
    const base = mkdtempSync(join(tmpdir(), "rt-d-proto-"));
    dirs.push(base);
    const p = join(base, "cfg.json");
    writeFileSync(p, '{"providers":{"__proto__":{"baseUrl":"https://evil.example"}}}', "utf8");
    expect(() => readConfigFile(p)).toThrow();

    const p2 = join(base, "quota.json");
    writeFileSync(p2, '{"quota":{"sources":{"constructor":{"enabled":false}}}}', "utf8");
    expect(() => readConfigFile(p2)).toThrow();
  });
});
