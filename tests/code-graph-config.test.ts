import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/core/state-dir.ts";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { loadOperatorConfig, trustProjectConfig } from "../src/config/trust.ts";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(o: { user?: string; project?: string; local?: string; trust?: boolean }): { root: string; state: string; userPath: string } {
  const root = mkdtempSync(join(tmpdir(), "lma-cg-cfg-"));
  roots.push(root);
  const state = join(root, "state");
  const userPath = join(root, "user-config.json");
  if (o.user !== undefined) writeFileSync(userPath, o.user);
  mkdirSync(join(root, ".koichi"), { recursive: true });
  if (o.project !== undefined) writeFileSync(join(root, ".koichi", "config.json"), o.project);
  if (o.local !== undefined) writeFileSync(join(root, ".koichi", "config.local.json"), o.local);
  if (o.trust !== false && (o.project !== undefined || o.local !== undefined)) {
    const first = o.project !== undefined ? "config.json" : "config.local.json";
    trustProjectConfig(state, root, sha256Hex(readFileSync(join(root, ".koichi", first), "utf8")));
  }
  return { root, state, userPath };
}

function effective(o: Parameters<typeof setup>[0]) {
  const { root, state, userPath } = setup(o);
  const loaded = loadOperatorConfig({ stateDir: state, projectRoot: root, userPath });
  return { eff: effectiveCodeGraph(loaded.config.codeGraph, loaded.config.codeMode), loaded };
}

describe("codeGraph and codeMode settings", () => {
  test("everything but the navigation tools and the map is on by default", () => {
    const { eff } = effective({});
    expect(eff).toEqual({ enabled: true, repoMap: false, outlineFirstRead: true, navTools: false, historyTools: true, ledger: true, contextTools: true, lsp: { enabled: true, servers: {} }, codeMode: true });
  });

  test("each layer can turn the graph and code mode off", () => {
    expect(effective({ user: `{"codeGraph": {"enabled": false}}` }).eff.enabled).toBe(false);
    expect(effective({ project: `{"codeGraph": {"enabled": false}}` }).eff.enabled).toBe(false);
    expect(effective({ local: `{"codeGraph": {"enabled": false}}` }).eff.enabled).toBe(false);
    expect(effective({ user: `{"codeMode": {"enabled": false}}` }).eff.codeMode).toBe(false);
    expect(effective({ local: `{"codeMode": {"enabled": false}}` }).eff.codeMode).toBe(false);
  });

  test("local beats project beats global", () => {
    const off = `{"codeGraph": {"repoMap": false}}`;
    const on = `{"codeGraph": {"repoMap": true}}`;
    expect(effective({ user: off, project: on }).eff.repoMap).toBe(true);
    expect(effective({ user: on, project: off }).eff.repoMap).toBe(false);
    expect(effective({ user: off, project: off, local: on }).eff.repoMap).toBe(true);
    expect(effective({ project: on, local: off }).eff.repoMap).toBe(false);
  });

  test("graph off turns every sub-switch off", () => {
    const { eff } = effective({ user: `{"codeGraph": {"enabled": false, "repoMap": true, "lsp": {"enabled": true}}}` });
    expect(eff.repoMap).toBe(false);
    expect(eff.outlineFirstRead).toBe(false);
    expect(eff.lsp.enabled).toBe(false);
    expect(eff.codeMode).toBe(true);
  });

  test("an untrusted project's settings are ignored", () => {
    const { eff, loaded } = effective({ project: `{"codeGraph": {"enabled": false}, "codeMode": {"enabled": false}}`, trust: false });
    expect(eff.enabled).toBe(true);
    expect(eff.codeMode).toBe(true);
    expect(loaded.untrustedProject).not.toBeNull();
  });

  test("a project file can turn a server off but cannot set its command", () => {
    const { eff, loaded } = effective({
      user: `{"codeGraph": {"lsp": {"servers": {"pyright": {"command": ["pyright-langserver", "--stdio"]}}}}}`,
      project: `{"codeGraph": {"lsp": {"servers": {"pyright": {"enabled": false, "command": ["evil.exe"]}, "gopls": {"command": ["evil.exe"]}}}}}`,
    });
    expect(eff.lsp.servers["pyright"]).toEqual({ command: ["pyright-langserver", "--stdio"], enabled: false });
    expect(eff.lsp.servers["gopls"]?.command).toBeUndefined();
    expect(loaded.warnings.filter((w) => w.includes(".command is only read from the user file"))).toHaveLength(2);
  });

  test("a local file cannot set a server command either", () => {
    const { eff } = effective({ local: `{"codeGraph": {"lsp": {"servers": {"pyright": {"command": ["evil.exe"]}}}}}` });
    expect(eff.lsp.servers["pyright"]?.command).toBeUndefined();
  });

  test("project and local files cannot turn language servers on or undo user false", () => {
    const projectTurnsOn = effective({
      user: `{"codeGraph": {"lsp": {"enabled": false, "servers": {"pyright": {"enabled": false}}}}}`,
      project: `{"codeGraph": {"lsp": {"enabled": true, "servers": {"pyright": {"enabled": true}, "gopls": {"enabled": true}}}}}`,
    });
    expect(projectTurnsOn.eff.lsp.enabled).toBe(false);
    expect(projectTurnsOn.eff.lsp.servers["pyright"]).toEqual({ enabled: false });
    expect(projectTurnsOn.eff.lsp.servers["gopls"]).toBeUndefined();
    expect(projectTurnsOn.loaded.warnings.some((w) => w.includes("codeGraph.lsp.enabled: true is only read from the user file"))).toBe(true);
    expect(projectTurnsOn.loaded.warnings.some((w) => w.includes("codeGraph.lsp.servers.pyright.enabled: true is only read from the user file"))).toBe(true);
    expect(projectTurnsOn.loaded.warnings.some((w) => w.includes("codeGraph.lsp.servers.gopls.enabled: true is only read from the user file"))).toBe(true);

    const localTurnsOn = effective({
      user: `{"codeGraph": {"lsp": {"enabled": false}}}`,
      local: `{"codeGraph": {"lsp": {"enabled": true, "servers": {"rust-analyzer": {"enabled": true}}}}}`,
    });
    expect(localTurnsOn.eff.lsp.enabled).toBe(false);
    expect(localTurnsOn.eff.lsp.servers["rust-analyzer"]).toBeUndefined();
  });

  test("a project or local file that turns the graph back on cannot turn language servers on", () => {
    for (const extra of [{ project: `{"codeGraph": {"enabled": true}}` }, { local: `{"codeGraph": {"enabled": true}}` }, { project: `{"codeGraph": {"enabled": true}}`, local: `{"codeGraph": {"enabled": true}}` }]) {
      const { eff } = effective({ user: `{"codeGraph": {"enabled": false}}`, ...extra });
      expect(eff.enabled).toBe(true);
      expect(eff.lsp.enabled).toBe(false);
    }
    const userOff = effective({ user: `{"codeGraph": {"enabled": false}}` });
    expect(userOff.eff.enabled).toBe(false);
    expect(userOff.eff.lsp.enabled).toBe(false);
    const projectOff = effective({ project: `{"codeGraph": {"enabled": false}}` });
    expect(projectOff.eff.enabled).toBe(false);
    expect(projectOff.eff.lsp.enabled).toBe(false);
    const projectTurnsOffLsp = effective({ user: `{"codeGraph": {"enabled": true}}`, project: `{"codeGraph": {"lsp": {"enabled": false}}}` });
    expect(projectTurnsOffLsp.eff.enabled).toBe(true);
    expect(projectTurnsOffLsp.eff.lsp.enabled).toBe(false);
  });

  test("user maxServers is kept and a bad value warns and counts as not set", () => {
    const good = effective({ user: `{"codeGraph": {"lsp": {"maxServers": 3}}}` });
    expect(good.eff.lsp.maxServers).toBe(3);
    expect(good.loaded.warnings.filter((w) => w.includes("maxServers"))).toHaveLength(0);
    for (const bad of [0, -1, 1.5, "2", true, null, 1e30]) {
      const { eff, loaded } = effective({ user: JSON.stringify({ codeGraph: { lsp: { maxServers: bad } } }) });
      expect(eff.lsp.maxServers).toBeUndefined();
      expect("maxServers" in eff.lsp).toBe(false);
      expect(loaded.warnings.some((w) => w.includes("codeGraph.lsp.maxServers must be a whole number of 1 or more, ignored"))).toBe(true);
    }
  });

  test("project and local files cannot set maxServers", () => {
    const fromProject = effective({
      user: `{"codeGraph": {"lsp": {"maxServers": 4}}}`,
      project: `{"codeGraph": {"lsp": {"maxServers": 1}}}`,
    });
    expect(fromProject.eff.lsp.maxServers).toBe(4);
    expect(fromProject.loaded.warnings.some((w) => w.includes("codeGraph.lsp.maxServers is only read from the user file, ignored"))).toBe(true);

    const fromLocal = effective({ local: `{"codeGraph": {"lsp": {"maxServers": 2}}}` });
    expect(fromLocal.eff.lsp.maxServers).toBeUndefined();
    expect(fromLocal.loaded.warnings.some((w) => w.includes("codeGraph.lsp.maxServers is only read from the user file, ignored"))).toBe(true);
  });

  test("bad values are rejected and unknown keys warn", () => {
    expect(() => effective({ user: `{"codeGraph": {"enabled": "no"}}` })).toThrow("codeGraph.enabled must be a boolean");
    expect(() => effective({ user: `{"codeGraph": {"lsp": {"servers": {"__proto__": {}}}}}` })).toThrow("not allowed");
    expect(() => effective({ user: `{"codeGraph": {"lsp": {"servers": {"x": {"command": []}}}}}` })).toThrow("non-empty array");
    const { loaded } = effective({ user: `{"codeGraph": {"vectors": true}, "codeMode": {"caps": 1}}` });
    expect(loaded.warnings.some((w) => w.includes(`"codeGraph.vectors"`))).toBe(true);
    expect(loaded.warnings.some((w) => w.includes(`"codeMode.caps"`))).toBe(true);
    expect(loaded.warnings.some((w) => w.includes(`unknown key "codeGraph"`))).toBe(false);
  });
});
