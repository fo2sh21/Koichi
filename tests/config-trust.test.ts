import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOperatorConfig, trustProjectConfig, trustStorePath } from "../src/config/trust.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(): { base: string; state: string; proj: string; userPath: string; projectPath: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-config-"));
  dirs.push(base);
  const state = join(base, "state");
  const proj = join(base, "proj");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(proj, ".local-model-agent"), { recursive: true });
  const userPath = join(base, "user.json");
  const projectPath = join(proj, ".local-model-agent", "config.json");
  return { base, state, proj, userPath, projectPath };
}

describe("project config trust", () => {
  test("an untrusted project file is ignored and reported", () => {
    const { state, proj, userPath, projectPath } = setup();
    writeFileSync(userPath, JSON.stringify({ instructions: "u" }), "utf8");
    writeFileSync(projectPath, JSON.stringify({ instructions: "p" }), "utf8");
    const result = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(result.config).toEqual({ instructions: "u" });
    expect(result.untrustedProject).not.toBeNull();
    expect(result.untrustedProject?.path).toBe(projectPath);
    expect(result.untrustedProject?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.untrustedProject?.text).toBe(readFileSync(projectPath, "utf8"));
  });

  test("once trusted, the project file is merged", () => {
    const { state, proj, userPath } = setup();
    writeFileSync(userPath, JSON.stringify({ instructions: "u" }), "utf8");
    writeFileSync(join(proj, ".local-model-agent", "config.json"), JSON.stringify({ instructions: "p" }), "utf8");
    const first = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(first.untrustedProject).not.toBeNull();
    const sha256 = first.untrustedProject?.sha256 ?? "";
    trustProjectConfig(state, proj, sha256);
    const second = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(second.config).toEqual({ instructions: "u\n\np" });
    expect(second.untrustedProject).toBeNull();
  });

  test("a changed project file needs trust again", () => {
    const { state, proj, userPath, projectPath } = setup();
    writeFileSync(userPath, JSON.stringify({ instructions: "u" }), "utf8");
    writeFileSync(projectPath, JSON.stringify({ instructions: "p" }), "utf8");
    const first = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    trustProjectConfig(state, proj, first.untrustedProject?.sha256 ?? "");
    writeFileSync(projectPath, JSON.stringify({ instructions: "p2" }), "utf8");
    const second = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(second.config).toEqual({ instructions: "u" });
    expect(second.untrustedProject).not.toBeNull();
  });

  test("no project file means nothing to trust", () => {
    const { state, proj, userPath } = setup();
    writeFileSync(userPath, JSON.stringify({ instructions: "u" }), "utf8");
    const result = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(result.untrustedProject).toBeNull();
    expect(result.config).toEqual({ instructions: "u" });
  });

  test("a corrupt trust store is an error", () => {
    const { state, proj } = setup();
    writeFileSync(trustStorePath(state), "not json", "utf8");
    let message = "";
    try {
      trustProjectConfig(state, proj, "0".repeat(64));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message.length > 0).toBe(true);
    expect(message).toContain("trust store");
  });
});
