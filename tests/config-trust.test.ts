import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_DIR } from "../src/core/app-name.ts";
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
  mkdirSync(join(proj, APP_DIR), { recursive: true });
  const userPath = join(base, "user.json");
  const projectPath = join(proj, APP_DIR, "config.json");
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
    writeFileSync(join(proj, APP_DIR, "config.json"), JSON.stringify({ instructions: "p" }), "utf8");
    const first = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(first.untrustedProject).not.toBeNull();
    const sha256 = first.untrustedProject?.sha256 ?? "";
    trustProjectConfig(state, proj, sha256);
    const second = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(second.config).toEqual({ instructions: "u\n\np" });
    expect(second.untrustedProject).toBeNull();
  });

  test("a trusted folder stays trusted after its config changes", () => {
    const { state, proj, userPath, projectPath } = setup();
    writeFileSync(userPath, JSON.stringify({ instructions: "u" }), "utf8");
    writeFileSync(projectPath, JSON.stringify({ instructions: "p" }), "utf8");
    const first = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    trustProjectConfig(state, proj, first.untrustedProject?.sha256 ?? "");
    writeFileSync(projectPath, JSON.stringify({ instructions: "p2" }), "utf8");
    const second = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(second.config).toEqual({ instructions: "u\n\np2" });
    expect(second.untrustedProject).toBeNull();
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

  test("a folder approved under the old hash rule stays trusted", () => {
    const { state, proj, userPath, projectPath } = setup();
    writeFileSync(userPath, JSON.stringify({ instructions: "u" }), "utf8");
    writeFileSync(projectPath, JSON.stringify({ instructions: "p" }), "utf8");
    writeFileSync(trustStorePath(state), JSON.stringify({ [realpathSync(proj)]: "0".repeat(64) }), "utf8");
    const result = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(result.untrustedProject).toBeNull();
    expect(result.config).toEqual({ instructions: "u\n\np" });
  });

  test("the local layer merges last, under the same folder trust", () => {
    const { state, proj, userPath, projectPath } = setup();
    writeFileSync(userPath, JSON.stringify({ instructions: "u", fallback: ["a"] }), "utf8");
    writeFileSync(projectPath, JSON.stringify({ instructions: "p", fallback: ["b"] }), "utf8");
    const localPath = join(proj, APP_DIR, "config.local.json");
    writeFileSync(localPath, JSON.stringify({ instructions: "l", fallback: ["c"] }), "utf8");
    const first = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(first.config).toEqual({ instructions: "u", fallback: ["a"] });
    expect(first.untrustedProject?.files.map((f) => f.path)).toEqual([projectPath, localPath]);
    trustProjectConfig(state, proj, first.untrustedProject?.sha256 ?? "");
    const second = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(second.config).toEqual({ instructions: "u\n\np\n\nl", fallback: ["c"] });
    expect(second.untrustedProject).toBeNull();
  });

  test("a local file alone still needs folder trust", () => {
    const { state, proj, userPath } = setup();
    writeFileSync(userPath, JSON.stringify({ instructions: "u" }), "utf8");
    const localPath = join(proj, APP_DIR, "config.local.json");
    writeFileSync(localPath, JSON.stringify({ instructions: "l" }), "utf8");
    const first = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(first.untrustedProject?.path).toBe(localPath);
    expect(first.config).toEqual({ instructions: "u" });
    trustProjectConfig(state, proj, first.untrustedProject?.sha256 ?? "");
    const second = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(second.untrustedProject).toBeNull();
    expect(second.config).toEqual({ instructions: "u\n\nl" });
  });

  test("warnings come only from the files that are used", () => {
    const { state, proj, userPath, projectPath } = setup();
    writeFileSync(userPath, JSON.stringify({ instructions: "u", x: 1 }), "utf8");
    writeFileSync(projectPath, JSON.stringify({ y: 1 }), "utf8");
    const first = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(first.warnings).toHaveLength(1);
    expect(first.warnings[0]).toContain("unknown key \"x\" ignored");
    trustProjectConfig(state, proj, first.untrustedProject?.sha256 ?? "");
    const second = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(second.warnings).toHaveLength(2);
    expect(second.warnings[1]).toContain("unknown key \"y\" ignored");
  });

  test("approvals in the shared project file are ignored with a warning", () => {
    const { state, proj, userPath, projectPath } = setup();
    writeFileSync(userPath, JSON.stringify({ approvals: { allow: ["read_file"] } }), "utf8");
    writeFileSync(projectPath, JSON.stringify({ instructions: "p", approvals: { allow: ["network_call"] } }), "utf8");
    writeFileSync(join(proj, APP_DIR, "config.local.json"), JSON.stringify({ approvals: { allow: ["write_file"] } }), "utf8");
    const first = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    trustProjectConfig(state, proj, first.untrustedProject?.sha256 ?? "");
    const second = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(second.config).toEqual({ instructions: "p", approvals: { allow: ["read_file", "write_file"] } });
    expect(second.warnings).toEqual([
      `operator config ${projectPath}: approvals is only read from the user file or config.local.json, ignored`,
    ]);
  });
});
