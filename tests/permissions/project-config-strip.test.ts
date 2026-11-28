import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_DIR } from "../../src/core/app-name.ts";
import { loadOperatorConfig, trustProjectConfig } from "../../src/config/trust.ts";

describe("permissions in project operator config files", () => {
  test("are ignored with a warning; only the user file and policy.json count", () => {
    const base = mkdtempSync(join(tmpdir(), "lma-permstrip-"));
    const state = join(base, "state");
    const proj = join(base, "proj");
    mkdirSync(state, { recursive: true });
    mkdirSync(join(proj, APP_DIR), { recursive: true });
    const userPath = join(base, "user.json");
    const projectPath = join(proj, APP_DIR, "config.json");
    const localPath = join(proj, APP_DIR, "config.local.json");
    writeFileSync(userPath, JSON.stringify({ permissions: { plan: { writeProject: "ask" } } }), "utf8");
    writeFileSync(projectPath, JSON.stringify({ instructions: "p", permissions: { plan: { writeProject: "allow" } } }), "utf8");
    writeFileSync(localPath, JSON.stringify({ permissions: { auto: { network: "deny" } } }), "utf8");
    const first = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    trustProjectConfig(state, proj, first.untrustedProject?.sha256 ?? "");
    const second = loadOperatorConfig({ stateDir: state, projectRoot: proj, userPath });
    expect(second.config.permissions).toEqual({ plan: { writeProject: "ask" } });
    expect(second.warnings.filter((w) => w.includes("permissions is only read"))).toHaveLength(2);
  });
});
