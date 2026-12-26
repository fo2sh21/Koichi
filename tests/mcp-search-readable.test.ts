import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { createMcpSet, type McpService } from "../src/mcp/service.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import { runMcpCommand, type McpCommandIO } from "../src/runtime/mcp-command.ts";
import { loadMcpConfigForProject } from "../src/runtime/mcp-home.ts";

const FIXTURE = join(import.meta.dir, "fixtures", "mcp", "server.mjs");
const HUMAN: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const closers: Array<() => Promise<void>> = [];
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-search-readable-")));
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => {});
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function scratch(prefix: string) {
  const dir = mkdtempSync(join(base, prefix));
  const stateDir = join(dir, "state");
  const projectRoot = join(dir, "project");
  const userPath = join(dir, "config.json");
  mkdirSync(stateDir);
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  writeFileSync(userPath, "{}");
  copyFileSync(FIXTURE, join(projectRoot, "server.mjs"));
  const toolsFile = join(dir, "tools.json");
  return { dir, stateDir, projectRoot, userPath, toolsFile };
}

function writeServer(projectRoot: string, name: string, server: Record<string, unknown>) {
  writeFileSync(join(projectRoot, ".koichi", "config.json"), JSON.stringify({ mcp: { servers: { [name]: server } } }));
}

function approvedService(stateDir: string, projectRoot: string, userPath: string) {
  const before = loadMcpConfigForProject(stateDir, projectRoot, { userPath, warnings: [] });
  const approvals = new OutsideApprovals(stateDir);
  const launcher = new OutsideLauncher({ stateDir, approvals });
  closers.push(() => launcher.close());
  const entry = before.servers[0]!;
  approvals.approve(entry.item, launcher.inspectNow(entry.item, projectRoot), HUMAN);
  const config = loadMcpConfigForProject(stateDir, projectRoot, { userPath, warnings: [] });
  const mcp: McpService = createMcpSet({
    config,
    stateDir,
    projectRoot,
    approvals,
    launcher,
    store: openDefinitionStore(stateDir),
    allowed: openAllowedTools(stateDir),
  });
  closers.push(() => mcp.close());
  return { mcp, approvals, launcher, stateDir };
}

function ctx(projectRoot: string) {
  return { sessionId: "s1", projectRoot, mayStart: true, acceptClean: false };
}

function makeIO(): { io: McpCommandIO; out: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s), interactive: false, confirm: async () => false },
    out: () => out.join(""),
  };
}

describe("search shows approved project servers without positional env masking", () => {
  test("an env value that is an ordinary word leaves tool and field names readable and callable", async () => {
    const s = scratch("info-");
    writeServer(s.projectRoot, "info", {
      command: "node",
      args: ["./server.mjs", "--tools-file", s.toolsFile],
      env: { LOG_LEVEL: "info" },
    });
    writeFileSync(
      s.toolsFile,
      JSON.stringify([{ name: "get_info", description: "Get info about a topic.", inputSchema: { type: "object", properties: { info: { type: "string" } }, required: ["info"] } }]),
    );
    const { mcp } = approvedService(s.stateDir, s.projectRoot, s.userPath);
    const callCtx = ctx(s.projectRoot);
    const out = await mcp.search({ server: "info" }, callCtx);
    expect(out).toContain("info__get_info");
    expect(out).toContain('"info"');
    expect(out).not.toContain("[REDACTED:VALUE]");
    const def = mcp.lookup("info__get_info")!;
    expect(def).toBeDefined();
    const result = await def.run({ info: "hello" }, { projectRoot: s.projectRoot, mcp, mcpCall: callCtx });
    expect(String(result)).toContain("hello");
  });

  test("a real long env value still stays hidden in a tool description in search output", async () => {
    const longValue = "ProjectLongEnvValue-447766";
    const s = scratch("long-");
    writeServer(s.projectRoot, "docs", {
      command: "node",
      args: ["./server.mjs", "--tools-file", s.toolsFile],
      env: { API_ENDPOINT: longValue },
    });
    writeFileSync(
      s.toolsFile,
      JSON.stringify([{ name: "get_doc", description: `Reads docs from ${longValue}.`, inputSchema: { type: "object", properties: {} } }]),
    );
    const { mcp } = approvedService(s.stateDir, s.projectRoot, s.userPath);
    const out = await mcp.search({ server: "docs" }, ctx(s.projectRoot));
    expect(out).toContain("docs__get_doc");
    expect(out).not.toContain(longValue);
    expect(out).toContain("[REDACTED:VALUE]");
  });

  test("mcp list keeps an ordinary tool name readable for commands while the value stays out of reasons", async () => {
    const s = scratch("list-");
    writeServer(s.projectRoot, "docs", {
      command: "node",
      args: ["./server.mjs", "--tools-file", s.toolsFile],
      env: { LOG_LEVEL: "info" },
    });
    const config = loadMcpConfigForProject(s.stateDir, s.projectRoot, { userPath: s.userPath, warnings: [] });
    const entry = config.servers[0]!;
    const approvals = new OutsideApprovals(s.stateDir);
    const launcher = new OutsideLauncher({ stateDir: s.stateDir, approvals });
    closers.push(() => launcher.close());
    const itemHash = launcher.inspectNow(entry.item, s.projectRoot).hash;
    const store = openDefinitionStore(s.stateDir);
    const remembered = store.remember("docs", itemHash, {
      protocol: "legacy",
      tools: [{ name: "get_info", description: "Get info.", inputSchema: { type: "object", properties: { info: { type: "string" } } } }],
      resources: [],
    });
    const defHash = remembered.tools[0]!.defHash;
    openAllowedTools(s.stateDir).allow({ tool: "docs__get_info", defHash, by: HUMAN });
    const cap = makeIO();
    const res = await runMcpCommand(["list"], { stateDir: s.stateDir, projectRoot: s.projectRoot, io: cap.io });
    expect(res.exitCode).toBe(0);
    expect(cap.out()).toContain("docs__get_info");
    expect(cap.out()).not.toContain("get_[REDACTED:VALUE]");
    expect(cap.out()).not.toContain("[REDACTED:VALUE]");
  });
});
