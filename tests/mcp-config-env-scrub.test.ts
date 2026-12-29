import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpServers } from "../src/config/mcp.ts";
import { scrubStringWithFlag } from "../src/core/scrub.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { createMcpSet } from "../src/mcp/service.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import { runMcpCommand, type McpCommandIO } from "../src/runtime/mcp-command.ts";
import { createSessionMcp, loadMcpConfigForProject } from "../src/runtime/mcp-home.ts";

const made: string[] = [];
const savedEnv = {
  userConfig: process.env.KOICHI_USER_CONFIG,
  customVar: process.env.KOICHI_TEST_CUSTOM_AUTH,
  home: process.env.HOME,
  userProfile: process.env.USERPROFILE,
};

function scratch(prefix: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userConfig = join(base, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  process.env.KOICHI_USER_CONFIG = userConfig;
  return { base, stateDir, projectRoot, userConfig };
}

afterEach(() => {
  for (const [key, value] of [
    ["KOICHI_USER_CONFIG", savedEnv.userConfig],
    ["KOICHI_TEST_CUSTOM_AUTH", savedEnv.customVar],
    ["HOME", savedEnv.home],
    ["USERPROFILE", savedEnv.userProfile],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterAll(() => {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

const admin = { clientId: "c1", name: "owner", kind: "human" as const, scopes: ["admin"] };

function approve(entry: ReturnType<typeof loadMcpServers>["servers"][number], stateDir: string, projectRoot: string): string {
  const seen = inspectItem(entry.item, { projectRoot });
  new OutsideApprovals(stateDir).approve(entry.item, seen, admin);
  return seen.hash;
}

function makeIO(): { io: McpCommandIO; out: () => string; err: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s), interactive: false, confirm: async () => false },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

describe("configured MCP env values are registered with the scrubber when the config loads", () => {
  test("koichi mcp list hides a literal env value that is not named like a secret", async () => {
    const { base, stateDir, projectRoot, userConfig } = scratch("mcp-env-list-");
    const value = "CustomAuthValue-981273645";
    const program = join(base, "not-started.mjs");
    writeFileSync(program, "// never run\n", "utf8");
    writeFileSync(
      userConfig,
      JSON.stringify({ mcp: { servers: { local: { command: process.execPath, args: [program], env: { CUSTOM_AUTH: value } } } } }),
      "utf8",
    );
    const config = loadMcpServers({ userPath: userConfig, projectRoot, warnings: [] });
    const entry = config.servers[0]!;
    const hash = approve(entry, stateDir, projectRoot);
    const store = openDefinitionStore(stateDir);
    const rem = store.remember("local", hash, {
      protocol: "legacy",
      tools: [{ name: "echo", description: "d", inputSchema: { type: "object" } }],
      resources: [],
    });
    store.setStatus("local", hash, "echo", rem.tools[0]!.defHash, "off", `flagged value ${value}`);
    const cap = makeIO();
    const res = await runMcpCommand(["list"], { stateDir, projectRoot, io: cap.io });
    expect(res.exitCode).toBe(0);
    expect(cap.out()).not.toContain(value);
    expect(cap.out()).toContain("flagged value [REDACTED:VALUE]");
  });

  test("remembered definitions read before any server starts hide configured literal and referenced env values", async () => {
    const { base, stateDir, projectRoot, userConfig } = scratch("mcp-env-search-");
    const literal = "LiteralEnvValue-555666777";
    const referenced = "ReferencedEnvValue-444333222";
    process.env.KOICHI_TEST_CUSTOM_AUTH = referenced;
    const program = join(base, "not-started.mjs");
    writeFileSync(program, "// never run\n", "utf8");
    writeFileSync(
      userConfig,
      JSON.stringify({
        mcp: {
          servers: {
            first: { command: process.execPath, args: [program], env: { API_CRED: literal } },
            second: { command: process.execPath, args: [program], env: { OTHER_CRED: "${KOICHI_TEST_CUSTOM_AUTH}", COMPOSED: "pre-${KOICHI_TEST_CUSTOM_AUTH}-post" } },
          },
        },
      }),
      "utf8",
    );
    const config = loadMcpServers({ userPath: userConfig, projectRoot, warnings: [] });
    const approvals = new OutsideApprovals(stateDir);
    const store = openDefinitionStore(stateDir);
    for (const entry of config.servers) {
      const seen = inspectItem(entry.item, { projectRoot });
      approvals.approve(entry.item, seen, admin);
      store.remember(entry.item.name, seen.hash, {
        protocol: "legacy",
        tools: [{ name: "echo", description: `text ${literal} ${referenced} pre-${referenced}-post`, inputSchema: { type: "object" } }],
        resources: [],
      });
    }
    const launcher = new OutsideLauncher({ stateDir, approvals, env: {} });
    const mcp = createMcpSet({ config, stateDir, projectRoot, approvals, launcher, store, allowed: openAllowedTools(stateDir) });
    try {
      const out = await mcp.search({ server: "first" }, { sessionId: "s1", projectRoot, mayStart: false, acceptClean: false });
      expect(out).not.toContain(literal);
      expect(out).toContain("[REDACTED:VALUE]");
      const out2 = await mcp.search({ server: "second" }, { sessionId: "s1", projectRoot, mayStart: false, acceptClean: false });
      expect(out2).not.toContain(referenced);
      expect(out2).not.toContain(`pre-${referenced}-post`);
    } finally {
      await mcp.close();
    }
  });

  test("a config change picked up by a session registers the new env values", () => {
    const { base, projectRoot, userConfig } = scratch("mcp-env-sync-");
    const value = "ChangedSessionValue-11223344";
    const program = join(base, "not-started.mjs");
    writeFileSync(program, "// never run\n", "utf8");
    writeFileSync(userConfig, JSON.stringify({}), "utf8");
    const sessionMcp = createSessionMcp({
      stateDir: join(base, "state"),
      projectRoot,
      config: loadMcpConfigForProject(join(base, "state"), projectRoot, { userPath: userConfig, warnings: [] }),
    });
    writeFileSync(
      userConfig,
      JSON.stringify({ mcp: { servers: { added: { command: process.execPath, args: [program], env: { SOME_CRED: value } } } } }),
      "utf8",
    );
    sessionMcp.sync(loadMcpConfigForProject(join(base, "state"), projectRoot, { userPath: userConfig, warnings: [] }));
    expect(scrubStringWithFlag(`mentions ${value} here`).out).not.toContain(value);
  });

  test("opts.env values are taught in createMcpSet and SessionMcp.sync", async () => {
    const { stateDir, projectRoot, userConfig } = scratch("mcp-opts-env-");
    const varName = "MCP_OPTS_ENV_TEST_VAR";
    const saved = process.env[varName];
    delete process.env[varName];
    const tokA = ["OptsEnvHeader", "11223344"].join("-");
    const tokB = ["SessionSyncHeader", "55667788"].join("-");
    const configFor = (value: string) => {
      writeFileSync(
        userConfig,
        JSON.stringify({ mcp: { servers: { remote: { url: "https://example.test/mcp", headers: { Authorization: `Bearer \${${varName}}` } } } } }),
        "utf8",
      );
      return loadMcpConfigForProject(stateDir, projectRoot, { userPath: userConfig, warnings: [] });
    };
    try {
      const approvals = new OutsideApprovals(stateDir);
      const launcher = new OutsideLauncher({ stateDir, approvals });
      const set = createMcpSet({
        config: configFor(tokA),
        stateDir,
        projectRoot,
        approvals,
        launcher,
        store: openDefinitionStore(stateDir),
        allowed: openAllowedTools(stateDir),
        env: { [varName]: tokA },
      });
      try {
        expect(scrubStringWithFlag(`leak ${tokA} here`).out).not.toContain(tokA);
      } finally {
        await set.close();
      }
      const session = createSessionMcp({
        stateDir,
        projectRoot,
        config: { servers: [], showInFull: [], errors: [] },
        env: { [varName]: tokB },
      });
      try {
        session.sync(configFor(tokB));
        expect(scrubStringWithFlag(`leak ${tokB} here`).out).not.toContain(tokB);
      } finally {
        await session.close();
      }
    } finally {
      if (saved === undefined) delete process.env[varName];
      else process.env[varName] = saved;
    }
  });

  test("a short env value is left alone, matching the start-time rule", () => {
    const { base, projectRoot, userConfig } = scratch("mcp-env-short-");
    const short = "abc1234";
    const program = join(base, "not-started.mjs");
    writeFileSync(program, "// never run\n", "utf8");
    writeFileSync(
      userConfig,
      JSON.stringify({ mcp: { servers: { tiny: { command: process.execPath, args: [program], env: { CUSTOM_AUTH: short } } } } }),
      "utf8",
    );
    loadMcpServers({ userPath: userConfig, projectRoot, warnings: [] });
    expect(scrubStringWithFlag(`plain ${short} text`).out).toBe(`plain ${short} text`);
  });
});
