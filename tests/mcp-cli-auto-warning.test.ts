import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpServers } from "../src/config/mcp.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { runMcpCommand, type McpCommandIO } from "../src/runtime/mcp-command.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("koichi mcp list shows automatic shown-in-full warnings", () => {
  test("name clashes are reported even when showInFull is not configured", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-cli-auto-warning-")));
    dirs.push(base);
    const stateDir = join(base, "state");
    const projectRoot = join(base, "project");
    const userConfig = join(base, "config.json");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(userConfig, JSON.stringify({ mcp: { servers: { srv: { command: process.execPath, args: ["-e", "0"] } } } }), "utf8");
    const entry = loadMcpServers({ userPath: userConfig, projectRoot, warnings: [] }).servers[0]!;
    const approvals = new OutsideApprovals(stateDir);
    const hash = inspectItem(entry.item, { projectRoot }).hash;
    approvals.approve(entry.item, inspectItem(entry.item, { projectRoot }), {
      clientId: "tester",
      name: "Tester",
      kind: "human",
      scopes: ["admin"],
    });
    const store = openDefinitionStore(stateDir);
    store.remember("srv", hash, {
      protocol: "2026-07-28",
      tools: [
        { name: "Foo", description: "One.", inputSchema: { type: "object", properties: {} } },
        { name: "foo", description: "Two.", inputSchema: { type: "object", properties: {} } },
      ],
      resources: [],
    });
    const out: string[] = [];
    const err: string[] = [];
    const io: McpCommandIO = {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      interactive: false,
      confirm: async () => false,
    };
    const res = await runMcpCommand(["list"], { stateDir, projectRoot, io, keychain: null });
    expect(res.exitCode).toBe(0);
    expect(err.join("")).toContain("tool names clash");
  });
});
