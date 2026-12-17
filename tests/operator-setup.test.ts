import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_DIR, USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { runCli } from "../src/runtime/cli.ts";
import { cliUserConfigPath, loadCliOperatorConfig, trustCliProject } from "../src/runtime/operator-setup.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(): { base: string; state: string; proj: string; projectPath: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-opsetup-"));
  dirs.push(base);
  const state = join(base, "state");
  const proj = join(base, "proj");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(proj, APP_DIR), { recursive: true });
  const projectPath = join(proj, APP_DIR, "config.json");
  return { base, state, proj, projectPath };
}

function saveUserConfigEnv(): string | undefined {
  return process.env[USER_CONFIG_ENV];
}

function restoreUserConfigEnv(saved: string | undefined): void {
  if (saved === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = saved;
}

describe("CLI operator config", () => {
  test("the user config next to the state dir is used", () => {
    const saved = saveUserConfigEnv();
    try {
      delete process.env[USER_CONFIG_ENV];
      const { base, state, proj } = setup();
      writeFileSync(join(base, "config.json"), JSON.stringify({ instructions: "u" }), "utf8");
      expect(loadCliOperatorConfig(state, proj, defaultCatalog().knownTools)).toEqual({ operatorInstructions: "u", warnings: [] });
      expect(cliUserConfigPath(state)).toBe(join(base, "config.json"));
    } finally {
      restoreUserConfigEnv(saved);
    }
  });

  test("an untrusted project is skipped with a warning naming the files", () => {
    const saved = saveUserConfigEnv();
    try {
      delete process.env[USER_CONFIG_ENV];
      const { base, state, proj, projectPath } = setup();
      writeFileSync(join(base, "config.json"), JSON.stringify({ instructions: "u" }), "utf8");
      writeFileSync(projectPath, JSON.stringify({ instructions: "p" }), "utf8");
      const got = loadCliOperatorConfig(state, proj, defaultCatalog().knownTools);
      expect(got.operatorInstructions).toBe("u");
      expect(got.warnings).toHaveLength(1);
      expect(got.warnings[0]).toContain(projectPath);
      expect(got.warnings[0]).toContain("cli.ts trust");
    } finally {
      restoreUserConfigEnv(saved);
    }
  });

  test("trust once, then the project instructions are used", () => {
    const saved = saveUserConfigEnv();
    try {
      delete process.env[USER_CONFIG_ENV];
      const { base, state, proj, projectPath } = setup();
      writeFileSync(join(base, "config.json"), JSON.stringify({ instructions: "u" }), "utf8");
      writeFileSync(projectPath, JSON.stringify({ instructions: "p" }), "utf8");
      expect(trustCliProject(state, proj)).toEqual({ trusted: [projectPath], alreadyTrusted: false });
      expect(trustCliProject(state, proj)).toEqual({ trusted: [], alreadyTrusted: true });
      const got = loadCliOperatorConfig(state, proj, defaultCatalog().knownTools);
      expect(got.operatorInstructions).toBe("u\n\np");
      expect(got.warnings).toEqual([]);
    } finally {
      restoreUserConfigEnv(saved);
    }
  });

  test("the trust command works through runCli", async () => {
    const saved = saveUserConfigEnv();
    try {
      delete process.env[USER_CONFIG_ENV];
      const { base, state, proj, projectPath } = setup();
      writeFileSync(join(base, "config.json"), JSON.stringify({ instructions: "u" }), "utf8");
      writeFileSync(projectPath, JSON.stringify({ instructions: "p" }), "utf8");
      const res = await runCli(["trust", "--state-dir", state, "--project-root", proj, "--db", join(base, "runs.db")]);
      expect(res.exitCode).toBe(0);
      expect(res.output).toEqual({ trusted: [projectPath], alreadyTrusted: false });
    } finally {
      restoreUserConfigEnv(saved);
    }
  });

  test("providers come through without the key leaking into warnings", () => {
    const saved = saveUserConfigEnv();
    try {
      delete process.env[USER_CONFIG_ENV];
      const { base, state, proj } = setup();
      writeFileSync(
        join(base, "config.json"),
        JSON.stringify({ providers: { "opencode-go": { apiKey: "test-key-123", model: "m" } }, zzz: 1 }),
        "utf8",
      );
      const got = loadCliOperatorConfig(state, proj, defaultCatalog().knownTools);
      expect(got.providers).toEqual({ "opencode-go": { apiKey: "test-key-123", model: "m" } });
      expect(got.warnings).toHaveLength(1);
      for (const w of got.warnings) expect(w).not.toContain("test-key-123");
    } finally {
      restoreUserConfigEnv(saved);
    }
  });

  test("the fallback list comes through", () => {
    const saved = saveUserConfigEnv();
    try {
      delete process.env[USER_CONFIG_ENV];
      const { base, state, proj } = setup();
      writeFileSync(join(base, "config.json"), JSON.stringify({ fallback: ["deepseek/m"] }), "utf8");
      expect(loadCliOperatorConfig(state, proj, defaultCatalog().knownTools)).toEqual({ fallback: ["deepseek/m"], warnings: [] });
    } finally {
      restoreUserConfigEnv(saved);
    }
  });

  test("valid approvals.allow entries pass through", () => {
    const saved = saveUserConfigEnv();
    try {
      delete process.env[USER_CONFIG_ENV];
      const { base, state, proj } = setup();
      writeFileSync(join(base, "config.json"), JSON.stringify({ approvals: { allow: ["write_file", "network_call"] } }), "utf8");
      expect(loadCliOperatorConfig(state, proj, defaultCatalog().knownTools)).toEqual({ approvalsAllow: ["write_file", "network_call"], warnings: [] });
    } finally {
      restoreUserConfigEnv(saved);
    }
  });

  test("approvals.allow entries that can never apply warn and are dropped", () => {
    const saved = saveUserConfigEnv();
    try {
      delete process.env[USER_CONFIG_ENV];
      const { base, state, proj } = setup();
      writeFileSync(
        join(base, "config.json"),
        JSON.stringify({ approvals: { allow: ["self_config", "persistent_effect", "write_file"] } }),
        "utf8",
      );
      const got = loadCliOperatorConfig(state, proj, defaultCatalog().knownTools);
      expect(got.approvalsAllow).toEqual(["write_file"]);
      expect(got.warnings).toEqual([
        'approvals.allow: "self_config" can never be auto-approved, ignored',
        'approvals.allow: "persistent_effect" can never be auto-approved, ignored',
      ]);
    } finally {
      restoreUserConfigEnv(saved);
    }
  });

  test("unknown approvals.allow entries warn and are dropped", () => {
    const saved = saveUserConfigEnv();
    try {
      delete process.env[USER_CONFIG_ENV];
      const { base, state, proj } = setup();
      writeFileSync(join(base, "config.json"), JSON.stringify({ approvals: { allow: ["bogus_tool", "write_file"] } }), "utf8");
      const got = loadCliOperatorConfig(state, proj, defaultCatalog().knownTools);
      expect(got.approvalsAllow).toEqual(["write_file"]);
      expect(got.warnings).toEqual(['approvals.allow: unknown tool or effect class "bogus_tool", ignored']);
    } finally {
      restoreUserConfigEnv(saved);
    }
  });

  test("approvals.allow keeps tools that only code-graph registries offer", () => {
    const saved = saveUserConfigEnv();
    try {
      delete process.env[USER_CONFIG_ENV];
      const { base, state, proj } = setup();
      writeFileSync(join(base, "config.json"), JSON.stringify({ approvals: { allow: ["run_script", "note_decision", "repo_map"] } }), "utf8");
      const got = loadCliOperatorConfig(state, proj, defaultCatalog().knownTools);
      expect(got.approvalsAllow).toEqual(["run_script", "note_decision", "repo_map"]);
      expect(got.warnings).toEqual([]);
    } finally {
      restoreUserConfigEnv(saved);
    }
  });

  test("inherited object names are not valid approvals.allow entries", () => {
    const saved = saveUserConfigEnv();
    try {
      delete process.env[USER_CONFIG_ENV];
      const { base, state, proj } = setup();
      writeFileSync(join(base, "config.json"), JSON.stringify({ approvals: { allow: ["constructor", "toString"] } }), "utf8");
      const got = loadCliOperatorConfig(state, proj, defaultCatalog().knownTools);
      expect(got.approvalsAllow).toBeUndefined();
      expect(got.warnings).toHaveLength(2);
    } finally {
      restoreUserConfigEnv(saved);
    }
  });

  test("approvalsAllow is omitted when nothing valid is left", () => {
    const saved = saveUserConfigEnv();
    try {
      delete process.env[USER_CONFIG_ENV];
      const { base, state, proj } = setup();
      writeFileSync(join(base, "config.json"), JSON.stringify({ approvals: { allow: ["bogus_tool"] } }), "utf8");
      const got = loadCliOperatorConfig(state, proj, defaultCatalog().knownTools);
      expect("approvalsAllow" in got).toBe(false);
      expect(got.warnings).toHaveLength(1);
      const empty = setup();
      writeFileSync(join(empty.base, "config.json"), JSON.stringify({ approvals: { allow: [] } }), "utf8");
      expect(loadCliOperatorConfig(empty.state, empty.proj, defaultCatalog().knownTools)).toEqual({ warnings: [] });
    } finally {
      restoreUserConfigEnv(saved);
    }
  });
});
