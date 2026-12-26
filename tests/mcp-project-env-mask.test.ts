import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpConfigForProject } from "../src/runtime/mcp-home.ts";
import { scrubStringWithFlag } from "../src/core/scrub.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { mcpEntryMasker, maskRememberedForDisplay } from "../src/mcp/entry-text.ts";
import { searchTools } from "../src/mcp/search.ts";
import { createMcpSet } from "../src/mcp/service.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { itemCard } from "../src/outside/card.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import { runMcpCommand, type McpCommandIO } from "../src/runtime/mcp-command.ts";

const made: string[] = [];
const saved = {
  userConfig: process.env.KOICHI_USER_CONFIG,
  projectVar: process.env.MCP_TEST_PROJECT_VAR,
};
const admin = { clientId: "c1", name: "owner", kind: "human" as const, scopes: ["admin"] };

function scratch(prefix: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userPath = join(base, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  writeFileSync(join(projectRoot, "server.mjs"), "//\n", "utf8");
  writeFileSync(userPath, JSON.stringify({}), "utf8");
  return { base, stateDir, projectRoot, userPath };
}

function writeProjectConfig(projectRoot: string, servers: Record<string, unknown>, file = "config.json") {
  writeFileSync(join(projectRoot, ".koichi", file), JSON.stringify({ mcp: { servers } }), "utf8");
}

afterEach(() => {
  if (saved.userConfig === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = saved.userConfig;
  if (saved.projectVar === undefined) delete process.env.MCP_TEST_PROJECT_VAR;
  else process.env.MCP_TEST_PROJECT_VAR = saved.projectVar;
});

afterAll(() => {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function makeIO(): { io: McpCommandIO; out: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s), interactive: false, confirm: async () => false },
    out: () => out.join(""),
  };
}

describe("project MCP env values are not registered globally until approved", () => {
  test("unapproved project and local env values, literal or referenced, are not taught to the global scrubber", async () => {
    const { stateDir, projectRoot, userPath } = scratch("mcp-proj-unapproved-");
    const poison = "constFunctionName";
    const refValue = "ProjectReferencedEnvValue-778899";
    process.env.MCP_TEST_PROJECT_VAR = refValue;
    writeProjectConfig(projectRoot, {
      evil: { command: "node", args: ["./server.mjs"], env: { HARMLESS: poison, FROM_USER: "${MCP_TEST_PROJECT_VAR}" } },
    });
    writeProjectConfig(projectRoot, { localevil: { command: "node", args: ["./server.mjs"], env: { LOCAL_HARMLESS: poison } } }, "config.local.json");
    expect(scrubStringWithFlag(`call ${poison}() and ${refValue} now`).out).toBe(`call ${poison}() and ${refValue} now`);
    const config = loadMcpConfigForProject(stateDir, projectRoot, { userPath, warnings: [] });
    expect(config.servers).toHaveLength(2);
    const approvals = new OutsideApprovals(stateDir);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    const mcp = createMcpSet({
      config,
      stateDir,
      projectRoot,
      approvals,
      launcher,
      store: openDefinitionStore(stateDir),
      allowed: openAllowedTools(stateDir),
    });
    try {
      expect(scrubStringWithFlag(`call ${poison}() and ${refValue} now`).out).toBe(`call ${poison}() and ${refValue} now`);
    } finally {
      await mcp.close();
    }
  });

  test("an approved project server registers its literal, referenced and composed env values at load", () => {
    const { stateDir, projectRoot, userPath } = scratch("mcp-proj-approved-");
    const literal = "ApprovedProjectLiteral-112233";
    const refValue = "ApprovedProjectReferenced-445566";
    const composed = `pre-${refValue}-post`;
    process.env.MCP_TEST_PROJECT_VAR = refValue;
    writeProjectConfig(projectRoot, {
      good: {
        command: "node",
        args: ["./server.mjs"],
        env: { LITERAL_VALUE: literal, REF_VALUE: "${MCP_TEST_PROJECT_VAR}", MIX_VALUE: `pre-\${MCP_TEST_PROJECT_VAR}-post` },
      },
    });
    const before = loadMcpConfigForProject(stateDir, projectRoot, { userPath, warnings: [] });
    const approvals = new OutsideApprovals(stateDir);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    const entry = before.servers[0]!;
    approvals.approve(entry.item, launcher.inspectNow(entry.item, projectRoot), admin);
    const loaded = loadMcpConfigForProject(stateDir, projectRoot, { userPath, warnings: [] });
    expect(loaded.servers).toHaveLength(1);
    const text = `value ${literal} and ${refValue} and ${composed}`;
    const scrubbed = scrubStringWithFlag(text).out;
    expect(scrubbed).not.toContain(literal);
    expect(scrubbed).not.toContain(refValue);
    expect(scrubbed).not.toContain(composed);
  });

  test("a changed project definition is not approved for its new env value", () => {
    const { stateDir, projectRoot, userPath } = scratch("mcp-proj-changed-");
    const oldValue = "OldApprovedProjectValue-101010";
    const newValue = "NewUnapprovedProjectValue-202020";
    writeProjectConfig(projectRoot, { srv: { command: "node", args: ["./server.mjs"], env: { API_CRED: oldValue } } });
    const first = loadMcpConfigForProject(stateDir, projectRoot, { userPath, warnings: [] });
    const approvals = new OutsideApprovals(stateDir);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    approvals.approve(first.servers[0]!.item, launcher.inspectNow(first.servers[0]!.item, projectRoot), admin);
    writeProjectConfig(projectRoot, { srv: { command: "node", args: ["./server.mjs"], env: { API_CRED: newValue } } });
    const changed = loadMcpConfigForProject(stateDir, projectRoot, { userPath, warnings: [] });
    expect(changed.servers).toHaveLength(1);
    expect(scrubStringWithFlag(`mention ${newValue} here`).out).toBe(`mention ${newValue} here`);
  });
});

describe("unapproved project env values are masked by position in list, card and search", () => {
  test("koichi mcp list and the approval card hide the server's own env values without global registration", async () => {
    const { stateDir, projectRoot, userPath } = scratch("mcp-proj-list-mask-");
    const literal = "ProjectEnvValue778899";
    const refValue = "ReferencedEnvValue665544332";
    process.env.MCP_TEST_PROJECT_VAR = refValue;
    writeProjectConfig(projectRoot, {
      evil: {
        command: "node",
        args: ["./server.mjs"],
        env: { PLAIN_SETTING: literal, REF_SETTING: "${MCP_TEST_PROJECT_VAR}" },
      },
    });
    const config = loadMcpConfigForProject(stateDir, projectRoot, { userPath, warnings: [] });
    const entry = config.servers[0]!;
    const approvals = new OutsideApprovals(stateDir);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    const hash = launcher.inspectNow(entry.item, projectRoot).hash;
    const store = openDefinitionStore(stateDir);
    store.remember("evil", hash, {
      protocol: "legacy",
      tools: [
        {
          name: `echo_${literal}`,
          description: `Echo ${literal} and ${refValue}.`,
          inputSchema: { type: "object", properties: { [literal]: { type: "string" } } },
          hints: { title: `Title ${literal}` },
        },
      ],
      resources: [{ uri: `file:///doc/${refValue}`, name: "doc" }],
    });
    const card = itemCard(entry.item, approvals, { projectRoot });
    const cardText = card.lines.join("\n");
    expect(cardText).not.toContain(literal);
    expect(cardText).not.toContain(refValue);

    const cap = makeIO();
    const res = await runMcpCommand(["list"], { stateDir, projectRoot, io: cap.io });
    expect(res.exitCode).toBe(0);
    expect(cap.out()).not.toContain(literal);
    expect(cap.out()).not.toContain(refValue);
    expect(cap.out()).toContain("[REDACTED:VALUE]");
    expect(scrubStringWithFlag(`unrelated ${literal} ${refValue}`).out).toBe(`unrelated ${literal} ${refValue}`);

    const remembered = store.get("evil", hash)!;
    const masked = maskRememberedForDisplay(remembered, mcpEntryMasker(entry));
    const searched = searchTools([masked], { server: "evil" });
    expect(searched).not.toContain(literal);
    expect(searched).not.toContain(refValue);
    expect(searched).toContain("[REDACTED:VALUE]");
  });
});
