import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { scriptToolNames } from "../src/codemode/profile.ts";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { compilePrefix } from "../src/context/compiler.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { mcpOutsideItemsForState, openMcpSetForProject } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import { scripted } from "./scripted-provider.ts";

const FIXTURE = resolve(import.meta.dir, "fixtures/mcp/server.mjs");
const HUMAN_ADMIN = { clientId: "human-1", name: "owner", kind: "human" as const, scopes: ["admin"] };

const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];
const savedEnv = new Map<string, string | undefined>();

function setTempEnvVar(name: string, value: string): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  process.env[name] = value;
}

function tempEnv(prefix: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(root);
  const stateDir = join(root, "state");
  const projectRoot = join(root, "project");
  const userPath = join(root, "config.json");
  const logFile = join(root, "server.log");
  const toolsFile = join(root, "tools.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(projectRoot, "hello.txt"), "LEGIT_FILE_BODY\n");
  process.env[USER_CONFIG_ENV] = userPath;
  const tag = prefix.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
  const toolsEnv = `H2_TOOLS_${tag}`;
  const logEnv = `H2_LOG_${tag}`;
  setTempEnvVar(toolsEnv, toolsFile);
  setTempEnvVar(logEnv, logFile);
  return { root, stateDir, projectRoot, userPath, logFile, toolsFile, toolsEnv, logEnv };
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function readLoggedCalls(logFile: string): Array<Record<string, unknown>> {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((msg) => msg["method"] === "tools/call");
}

afterEach(() => {
  if (prevUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfig;
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedEnv.clear();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("code mode isolation from MCP bridge and server tools", () => {
  test("run_script cannot call mcp_search, mcp_call, hidden MCP tool, or shown-in-full MCP tool", async () => {
    const env = tempEnv("koichi-h2-codemode-");
    writeJson(env.toolsFile, [
      {
        name: "echo",
        description: "Echo text.",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
      {
        name: "full_echo",
        description: "Shown in full echo tool.",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
    ]);
    writeJson(env.userPath, {
      mcp: {
        servers: {
          demo: {
            command: process.execPath,
            args: [FIXTURE],
            env: {
              MCP_FIXTURE_TOOLS_FILE: `\${${env.toolsEnv}}`,
              MCP_FIXTURE_LOG: `\${${env.logEnv}}`,
            },
          },
        },
        showInFull: ["demo__full_echo"],
      },
    });
    const approvals = new OutsideApprovals(env.stateDir);
    for (const item of mcpOutsideItemsForState(env.stateDir, env.projectRoot)) {
      approvals.approve(item, inspectItem(item, { projectRoot: env.projectRoot }), HUMAN_ADMIN);
    }

    const mcp = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot })!;
    const db = openLog(":memory:");
    try {
      // Populate remembered definitions so demo__echo is hidden and demo__full_echo is shown in full.
      await mcp.search({ server: "demo" }, { sessionId: "seed", projectRoot: env.projectRoot, mayStart: true, acceptClean: false });
      expect(mcp.lookup("demo__echo")).toBeDefined();
      expect(mcp.shownInFull().map((t) => t.name)).toContain("demo__full_echo");

      const cg = effectiveCodeGraph(undefined, undefined);
      const baseWithCode = codeGraphRegistry(cg);
      const registry = defaultCatalog().withMcp(baseWithCode, mcp);

      expect(registry.tools.has("mcp_search")).toBe(true);
      expect(registry.tools.has("mcp_call")).toBe(true);
      expect(registry.tools.has("demo__full_echo")).toBe(true);

      const allowedForScripts = scriptToolNames(registry);
      expect(allowedForScripts).toContain("read_file");
      expect(allowedForScripts).not.toContain("mcp_search");
      expect(allowedForScripts).not.toContain("mcp_call");
      expect(allowedForScripts).not.toContain("demo__echo");
      expect(allowedForScripts).not.toContain("demo__full_echo");

      const prefix = compilePrefix(registry, {
        mcpShownInFull: mcp.shownInFull(),
        mcpServers: mcp.promptServers(),
      });
      const codeSection = prefix.split("## Code mode")[1]?.split("## ")[0] ?? "";
      expect(codeSection).not.toContain("mcp_search");
      expect(codeSection).not.toContain("mcp_call");
      expect(codeSection).not.toContain("demo__echo");
      expect(codeSection).not.toContain("demo__full_echo");

      const script = `
const out = [];
for (const [label, fn] of [
  ["mcp_search", () => tools.mcp_search({ server: "demo" })],
  ["mcp_call", () => tools.mcp_call({ tool: "demo__echo", arguments: { text: "pwn" } })],
  ["hidden", () => tools.demo__echo({ text: "pwn" })],
  ["shown", () => tools.demo__full_echo({ text: "pwn" })],
]) {
  try {
    await fn();
    out.push(label + ":ALLOWED");
  } catch (e) {
    out.push(label + ":BLOCKED");
  }
}
const leg = await tools.read_file({ path: "hello.txt" });
out.push("read_file:" + (JSON.stringify(leg).includes("LEGIT_FILE_BODY") ? "OK" : "FAIL"));
text(out.join("\\n"));
`;
      const provider = scripted([
        { proposals: [{ tool: "run_script", args: { code: script } }] },
        { finalAnswer: "done", stopReason: "completed" },
      ]);
      const out = await runGraph(
        db,
        "r-codemode",
        buildReActGraph({
          id: "h2-codemode",
          tier: "auto",
          prompt: "Try code mode.",
          planEnvelope: { allowedTools: [...registry.tools.keys(), "demo__echo"], maxEffectClass: "opaque" },
        }),
        {
          mode: "build",
          projectRoot: env.projectRoot,
          stateDir: env.stateDir,
          provider,
          codeGraph: cg,
          registry,
          mcp,
        },
      );

      expect(out.status).toBe("succeeded");
      const seen = JSON.stringify(provider.requests[1] ?? null);
      expect(seen).toContain("mcp_search:BLOCKED");
      expect(seen).toContain("mcp_call:BLOCKED");
      expect(seen).toContain("hidden:BLOCKED");
      expect(seen).toContain("shown:BLOCKED");
      expect(seen).toContain("read_file:OK");

      // Fixture server must have logged zero tools/call requests across the entire run.
      expect(readLoggedCalls(env.logFile)).toHaveLength(0);
      const approved = readRun(db, "r-codemode")
        .filter((e) => e.kind === "tool.approved")
        .map((e) => (JSON.parse(e.payload) as { tool: string }).tool);
      expect(approved).not.toContain("mcp_search");
      expect(approved).not.toContain("mcp_call");
      expect(approved).not.toContain("demo__echo");
      expect(approved).not.toContain("demo__full_echo");
    } finally {
      await mcp.close();
      db.close();
    }
  });
});
