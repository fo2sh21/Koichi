import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchTools } from "../src/mcp/search.ts";
import type { McpRemembered } from "../src/mcp/types.ts";
import { runMcpCommand, type McpCommandIO } from "../src/runtime/mcp-command.ts";

const made: string[] = [];

afterAll(() => {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-cli-usage-")));
  made.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  return { base, stateDir, projectRoot };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const io: McpCommandIO = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    interactive: false,
    confirm: async () => false,
  };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

describe("koichi mcp and mcp_search usage errors", () => {
  test("unknown options exit 1 with one plain line and do not touch config", async () => {
    const { stateDir, projectRoot } = scratch();
    for (const argv of [["list", "--bogus-flag"], ["list", "--bogus=1"], ["allow", "srv__x", "--nope"]]) {
      const cap = capture();
      const res = await runMcpCommand(argv, { stateDir, projectRoot, io: cap.io });
      expect(res.exitCode).toBe(1);
      expect(cap.out()).toBe("");
      const lines = cap.err().trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("unknown option");
      expect(lines[0]).toContain("usage: koichi mcp");
    }
  });

  test("known options still work alongside the subcommand", async () => {
    const { stateDir, projectRoot } = scratch();
    const cap = capture();
    const res = await runMcpCommand(["list", `--state-dir=${stateDir}`, "--project-root", projectRoot], { stateDir, projectRoot, io: cap.io });
    expect(res.exitCode).toBe(0);
    expect(cap.err()).toBe("");
    expect(cap.out()).toBe("no MCP servers are set up here\n");
  });

  test("mcp_search with neither query nor server explains how to use it and lists servers", () => {
    const remembered: McpRemembered = {
      server: "github",
      itemHash: "h1",
      protocol: "legacy",
      tools: [{ definition: { name: "list_issues", description: "List issues.", inputSchema: { type: "object" } }, defHash: "d1", status: "on", textChecked: true }],
      resources: [],
      at: "2026-01-01T00:00:00.000Z",
    };
    const out = searchTools([remembered], {});
    expect(out).toContain("No tools matched");
    expect(out).toContain("Pass a query or a server name");
    expect(out).toContain("Servers: github");
    const empty = searchTools([], {});
    expect(empty).toContain("Pass a query or a server name");
    expect(empty).toContain("No servers");
    expect(searchTools([remembered], { query: "issues" })).toContain("github__list_issues");
  });
});
