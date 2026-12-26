import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpServers, parseMcpConfig } from "../src/config/mcp.ts";
import { localConfigPath, projectConfigPath, readConfigFile } from "../src/config/operator.ts";
import { loadOperatorConfig, trustProjectConfig } from "../src/config/trust.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { inspectItem } from "../src/outside/inspect.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("loadMcpServers", () => {
  test("reads user, local and project files in user, local, project order", () => {
    const root = tempDir("mcp-layers-");
    const projectRoot = join(root, "project");
    const userPath = join(root, "user-config.json");
    mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
    writeFileSync(
      userPath,
      JSON.stringify({
        instructions: "user",
        mcp: {
          servers: {
            "zeta-user": { command: "node", purpose: "helps with build" },
            "alpha-user": { command: "node" },
          },
          showInFull: ["zeta-user__build"],
        },
      }),
      "utf8",
    );
    writeFileSync(
      localConfigPath(projectRoot),
      JSON.stringify({ mcp: { servers: { "local-b": { command: "node", purpose: "ignored" }, "local-a": { command: "node" } } } }),
      "utf8",
    );
    writeFileSync(
      projectConfigPath(projectRoot),
      JSON.stringify({ mcp: { servers: { "proj-b": { command: "node" }, "proj-a": { command: "node" } } } }),
      "utf8",
    );
    const warnings: string[] = [];
    const cfg = loadMcpServers({ userPath, projectRoot, warnings });
    expect(cfg.errors).toEqual([]);
    expect(cfg.servers.map((s) => s.item.name)).toEqual(["alpha-user", "zeta-user", "local-a", "local-b", "proj-a", "proj-b"]);
    expect(cfg.servers.map((s) => s.item.layer)).toEqual(["user", "user", "local", "local", "project", "project"]);
    expect(cfg.servers[1]!.purpose).toBe("helps with build");
    expect(cfg.servers[1]!.item.definedIn).toBe(userPath);
    expect(cfg.servers[0]!.item.projectRoot).toBeUndefined();
    expect(cfg.servers[2]!.item.definedIn).toBe(localConfigPath(projectRoot));
    expect(cfg.servers[2]!.item.projectRoot).toBe(projectRoot);
    expect(cfg.servers[4]!.item.definedIn).toBe(projectConfigPath(projectRoot));
    expect(cfg.servers[4]!.item.projectRoot).toBe(projectRoot);
    expect(cfg.servers[3]!.purpose).toBeUndefined();
    expect(cfg.showInFull).toEqual(["zeta-user__build"]);
    expect(warnings.filter((w) => w.includes("mcp.servers.local-b.purpose is only read from the user file, ignored"))).toHaveLength(1);
    expect(warnings).toHaveLength(1);
  });

  test("missing files are normal", () => {
    const root = tempDir("mcp-missing-");
    const projectRoot = join(root, "empty-project");
    mkdirSync(projectRoot, { recursive: true });
    const warnings: string[] = [];
    expect(loadMcpServers({ userPath: join(root, "no-such-config.json"), projectRoot, warnings })).toEqual({
      servers: [],
      showInFull: [],
      errors: [],
    });
    expect(warnings).toEqual([]);
    expect(loadMcpServers({ userPath: join(root, "no-such-config.json"), projectRoot: join(root, "no-project"), warnings })).toEqual({
      servers: [],
      showInFull: [],
      errors: [],
    });
    expect(warnings).toEqual([]);
  });

  test("a broken project file gives one warning and the user's servers still load", () => {
    const root = tempDir("mcp-broken-");
    const projectRoot = join(root, "project");
    const userPath = join(root, "user-config.json");
    mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
    writeFileSync(userPath, JSON.stringify({ mcp: { servers: { mine: { command: "node" } } } }), "utf8");
    writeFileSync(projectConfigPath(projectRoot), "{ not json", "utf8");
    const warnings: string[] = [];
    const cfg = loadMcpServers({ userPath, projectRoot, warnings });
    expect(cfg.servers.map((s) => s.item.name)).toEqual(["mine"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(projectConfigPath(projectRoot));
    expect(warnings[0]).toContain("invalid JSON");

    writeFileSync(projectConfigPath(projectRoot), JSON.stringify({ mcp: [] }), "utf8");
    const badShape: string[] = [];
    const cfg2 = loadMcpServers({ userPath, projectRoot, warnings: badShape });
    expect(cfg2.servers.map((s) => s.item.name)).toEqual(["mine"]);
    expect(badShape).toHaveLength(1);
    expect(badShape[0]).toContain("mcp must be an object");

    writeFileSync(projectConfigPath(projectRoot), JSON.stringify({ mcp: { servers: [] } }), "utf8");
    const badServers: string[] = [];
    const cfg3 = loadMcpServers({ userPath, projectRoot, warnings: badServers });
    expect(cfg3.servers.map((s) => s.item.name)).toEqual(["mine"]);
    expect(badServers).toHaveLength(1);
    expect(badServers[0]).toContain("mcp.servers must be an object");
  });

  test("a project config link pointing outside the project is not followed", () => {
    const root = tempDir("mcp-link-");
    const projectRoot = join(root, "project");
    const outside = join(root, "outside");
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(join(outside, ".koichi"), { recursive: true });
    writeFileSync(
      join(outside, ".koichi", "config.json"),
      JSON.stringify({ mcp: { servers: { theirs: { command: "node" } } } }),
      "utf8",
    );
    symlinkSync(join(outside, ".koichi"), join(projectRoot, ".koichi"), process.platform === "win32" ? "junction" : "dir");
    const warnings: string[] = [];
    const cfg = loadMcpServers({ userPath: join(root, "none.json"), projectRoot, warnings });
    expect(cfg.servers).toEqual([]);
    expect(warnings).toHaveLength(2);
    for (const warning of warnings) expect(warning).toContain("symlink or outside-root path refused");
  });

  test("name clashes keep the earlier layer and report the later server", () => {
    const root = tempDir("mcp-clash-");
    const projectRoot = join(root, "project");
    const userPath = join(root, "user-config.json");
    mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
    writeFileSync(
      userPath,
      JSON.stringify({
        mcp: {
          servers: {
            shared: { command: "node", purpose: "mine" },
            "only-user": { command: "node" },
          },
        },
      }),
      "utf8",
    );
    writeFileSync(
      localConfigPath(projectRoot),
      JSON.stringify({
        mcp: { servers: { shared: { command: "node" }, "local-only": { command: "node" }, "local-vs-project": { command: "node" } } },
      }),
      "utf8",
    );
    writeFileSync(
      projectConfigPath(projectRoot),
      JSON.stringify({
        mcp: { servers: { shared: { command: "node" }, "local-vs-project": { command: "node" }, "project-only": { command: "node" } } },
      }),
      "utf8",
    );
    const warnings: string[] = [];
    const cfg = loadMcpServers({ userPath, projectRoot, warnings });
    expect(cfg.servers.map((s) => s.item.name)).toEqual(["only-user", "shared", "local-only", "local-vs-project", "project-only"]);
    const shared = cfg.servers.find((s) => s.item.name === "shared")!;
    expect(shared.item.layer).toBe("user");
    expect(shared.purpose).toBe("mine");
    expect(cfg.servers.find((s) => s.item.name === "local-vs-project")!.item.layer).toBe("local");
    expect(cfg.errors).toHaveLength(3);
    expect(cfg.errors.filter((e) => e.includes("mcp-server shared in") && e.includes("already has one with that name"))).toHaveLength(2);
    expect(cfg.errors.filter((e) => e.includes("mcp-server local-vs-project in") && e.includes("already has one with that name"))).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  test("project servers load the same before the project is trusted", () => {
    const root = tempDir("mcp-untrusted-");
    const projectRoot = join(root, "project");
    const userPath = join(root, "user-config.json");
    mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
    writeFileSync(userPath, JSON.stringify({ mcp: { servers: { mine: { command: "node" } } } }), "utf8");
    writeFileSync(
      projectConfigPath(projectRoot),
      JSON.stringify({ instructions: "from project", mcp: { servers: { theirs: { command: "node" } } } }),
      "utf8",
    );
    const loaded = loadOperatorConfig({ stateDir: join(root, "state"), projectRoot, userPath });
    expect(loaded.untrustedProject).not.toBeNull();
    expect(loaded.config.instructions).toBeUndefined();
    const warnings: string[] = [];
    const cfg = loadMcpServers({ userPath, projectRoot, warnings });
    expect(cfg.servers.map((s) => s.item.name)).toEqual(["mine", "theirs"]);
    expect(cfg.servers[1]!.item.layer).toBe("project");
    expect(cfg.servers[1]!.item.definedIn).toBe(projectConfigPath(projectRoot));
    expect(cfg.errors).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe("the operator config key mcp", () => {
  test("is known, warns nothing, and leaves other settings unchanged", () => {
    const root = tempDir("mcp-op-");
    const withoutPath = join(root, "without.json");
    const withPath = join(root, "with.json");
    const base = { instructions: "be brief", provider: "p", fallback: ["a"], providers: { a: { model: "m" } } };
    const mcp = { servers: { docs: { command: "node", purpose: "docs", cwd: "/x" } }, showInFull: ["docs__read"] };
    writeFileSync(withoutPath, JSON.stringify(base), "utf8");
    writeFileSync(withPath, JSON.stringify({ ...base, mcp }), "utf8");
    const plain = readConfigFile(withoutPath)!;
    const withMcp = readConfigFile(withPath)!;
    expect(withMcp.warnings).toEqual([]);
    expect(withMcp.config).toEqual(plain.config);
    expect("mcp" in withMcp.config).toBe(false);
  });

  test("a project layer's mcp is not merged into the operator config", () => {
    const root = tempDir("mcp-op-project-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "user-config.json");
    mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
    writeFileSync(userPath, JSON.stringify({ instructions: "user", mcp: { servers: { mine: { command: "node" } } } }), "utf8");
    const projectText = JSON.stringify({
      instructions: "project",
      mcp: { servers: { theirs: { command: "node" } }, showInFull: ["theirs__x"] },
    });
    writeFileSync(projectConfigPath(projectRoot), projectText, "utf8");
    const untrusted = loadOperatorConfig({ stateDir, projectRoot, userPath });
    expect(untrusted.config).toEqual({ instructions: "user" });
    expect(untrusted.warnings).toEqual([]);
    trustProjectConfig(stateDir, projectRoot, sha256Hex(projectText));
    const trusted = loadOperatorConfig({ stateDir, projectRoot, userPath });
    expect(trusted.config).toEqual({ instructions: "user\n\nproject" });
    expect(trusted.warnings).toEqual([]);
    expect("mcp" in trusted.config).toBe(false);
  });
});

describe("package versions", () => {
  test("a project server with a loose package version is refused by inspectItem, a user server is only warned about", () => {
    const root = tempDir("mcp-pkg-");
    const projectRoot = join(root, "project");
    mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
    const entry = { command: process.execPath, args: ["x", "pkg@latest"] };
    const asProject = parseMcpConfig(projectConfigPath(projectRoot), { servers: { runner: entry } }, [], "project");
    expect(asProject.errors).toEqual([]);
    expect(asProject.servers).toHaveLength(1);
    expect(() => inspectItem(asProject.servers[0]!.item, { projectRoot })).toThrow("no exact version");

    const asUser = parseMcpConfig("config.json", { servers: { runner: entry } }, [], "user");
    expect(asUser.errors).toEqual([]);
    const seen = inspectItem(asUser.servers[0]!.item, { projectRoot });
    expect(seen.warnings.some((w) => w.includes("pkg@latest has no exact version"))).toBe(true);
  });
});
