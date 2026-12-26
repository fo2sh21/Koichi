import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compilePrefix } from "../src/context/compiler.ts";
import { estimateTokens } from "../src/context/measure.ts";
import { MAX_PROMPT_SERVERS_TOKENS } from "../src/mcp/service.ts";
import { openMcpSetForProject } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const dirs: string[] = [];
const saved = process.env.KOICHI_USER_CONFIG;

afterEach(() => {
  if (saved === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = saved;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(servers: Record<string, { command: string; args: string[]; purpose?: string }>) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-prompt-budget-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userConfig = join(base, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(userConfig, JSON.stringify({ mcp: { servers } }));
  process.env.KOICHI_USER_CONFIG = userConfig;
  const mcp = openMcpSetForProject({ stateDir, projectRoot, userPath: userConfig })!;
  return { base, stateDir, projectRoot, userConfig, mcp };
}

function renderedSectionTokens(list: Array<{ name: string; purpose?: string }>): number {
  const base = JSON.parse(compilePrefix(defaultCatalog().base)) as { system: string };
  const withServers = JSON.parse(compilePrefix(defaultCatalog().base, { mcpServers: list })) as { system: string };
  const section = withServers.system.replace(base.system, "").trim();
  expect(section).toContain("## External tool servers");
  return estimateTokens(section);
}

describe("external servers prompt section budget", () => {
  test("counts the section header and overflow line and stays within 500 tokens", () => {
    const servers: Record<string, { command: string; args: string[]; purpose: string }> = {};
    for (let i = 0; i < 20; i++) {
      servers[`srv-${i}`] = {
        command: process.execPath,
        args: ["-e", "process.exit(1)"],
        purpose: "This is a realistic server purpose describing various developer workflow tools and operations",
      };
    }
    const { mcp } = setup(servers);
    try {
      const list = mcp.promptServers();
      expect(list.length).toBeGreaterThan(0);
      expect(list.length).toBeLessThan(20);
      expect(list.at(-1)!.name).toMatch(/^and \d+ more: search to see them$/);
      expect(renderedSectionTokens(list)).toBeLessThanOrEqual(MAX_PROMPT_SERVERS_TOKENS);
    } finally {
      void mcp.close();
    }
  });

  test("reserves and prints the and-1-more line when only the last server does not fit", () => {
    const servers: Record<string, { command: string; args: string[]; purpose: string }> = {};
    for (let i = 0; i < 7; i++) {
      servers[`srv${i}`] = { command: process.execPath, args: ["-e", "process.exit(1)"], purpose: "p".repeat(185) };
    }
    const { mcp } = setup(servers);
    try {
      const list = mcp.promptServers();
      expect(list.map((s) => s.name)).toEqual(["srv0", "srv1", "srv2", "srv3", "srv4", "srv5", "and 1 more: search to see them"]);
      expect(renderedSectionTokens(list)).toBeLessThanOrEqual(MAX_PROMPT_SERVERS_TOKENS);
    } finally {
      void mcp.close();
    }
  });
});
