import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL } from "../src/mcp/types.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { mcpOutsideItemsForState, openMcpSetForProject } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const FIXTURE = resolve(import.meta.dir, "fixtures/mcp/server.mjs");
const HUMAN_ADMIN = { clientId: "human-1", name: "owner", kind: "human" as const, scopes: ["admin"] };
const TOOLS_A = [{ name: "echo", description: "Echo.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }];
const TOOLS_B = [{ name: "other", description: "Other.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }];

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isAlive(pid);
}

function readPid(path: string): number {
  return Number(readFileSync(path, "utf8").trim());
}

function readCalls(logFile: string): Array<Record<string, unknown>> {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((m) => m["method"] === "tools/call");
}

function setup(prefix: string) {
  const prev = process.env[USER_CONFIG_ENV];
  const root = mkdtempSync(join(tmpdir(), prefix));
  const stateDir = join(root, "state");
  const projectRoot = join(root, "project");
  const userPath = join(root, "config.json");
  const logFile = join(root, "server.log");
  const pidFile = join(root, "server.pid");
  const toolsA = join(root, "toolsA.json");
  const toolsB = join(root, "toolsB.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(toolsA, JSON.stringify(TOOLS_A));
  writeFileSync(toolsB, JSON.stringify(TOOLS_B));
  const writeConfig = (tools: "a" | "b" | "unrelated" | "broken") => {
    if (tools === "broken") {
      writeFileSync(userPath, "{ not json");
      return;
    }
    const demo = {
      command: process.execPath,
      args: [FIXTURE, "--tools-file", tools === "a" || tools === "unrelated" ? toolsA : toolsB, "--pid-file", pidFile],
      env: { MCP_FIXTURE_LOG: logFile },
    };
    const servers: Record<string, unknown> = { demo };
    if (tools === "unrelated") {
      servers["other"] = { command: process.execPath, args: [FIXTURE, "--tools-file", toolsB] };
    }
    writeFileSync(userPath, JSON.stringify({ mcp: { servers } }));
  };
  writeConfig("a");
  process.env[USER_CONFIG_ENV] = userPath;
  const approvals = new OutsideApprovals(stateDir);
  for (const item of mcpOutsideItemsForState(stateDir, projectRoot)) {
    approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);
  }
  return {
    root,
    stateDir,
    projectRoot,
    userPath,
    logFile,
    pidFile,
    writeConfig,
    prev,
  };
}

describe("rt79 fix server settings checked before a call", () => {
  test("a resumed question does not run the old server after its settings changed", async () => {
    const env = setup("rt79-fix-cfg-pause-");
    const db = openLog(join(env.root, "runs.db"));
    let mcp: ReturnType<typeof openMcpSetForProject>;
    try {
      mcp = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot })!;
      const catalog = defaultCatalog();
      const registry = catalog.withMcp(catalog.base, mcp);
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "s1", name: MCP_SEARCH_TOOL, args: { server: "demo" } }] }),
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "demo__echo", arguments: { text: "old-config" } } }] }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const base = { mode: "build" as const, attended: true, projectRoot: env.projectRoot, stateDir: env.stateDir, provider, registry, mcp };
      const manifest = buildReActGraph({
        id: "rt79-fix-cfg-paused",
        prompt: "Call echo.",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const paused = await runGraph(db, "r-cfg", manifest, base);
      expect(paused.status).toBe("paused");
      const pid = readPid(env.pidFile);
      env.writeConfig("b");
      const done = await resumeGraph(db, "r-cfg", { ...base, humanApprovalId: "yes-1" });
      const results = done.events
        .filter((e) => e.kind === "tool.result")
        .map((e) => JSON.parse(e.payload) as { ok?: boolean; error?: string });
      expect(readCalls(env.logFile).length).toBe(0);
      expect(results.some((r) => r.ok === false && /settings changed/i.test(r.error ?? "") && /search for the tool again/i.test(r.error ?? ""))).toBe(true);
      expect(await waitDead(pid)).toBe(true);
    } finally {
      await mcp!.close().catch(() => {});
      db.close();
      if (env.prev === undefined) delete process.env[USER_CONFIG_ENV];
      else process.env[USER_CONFIG_ENV] = env.prev;
      await new Promise((r) => setTimeout(r, 100));
      rmSync(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 20000);

  for (const change of ["target", "unrelated", "broken"] as const) {
    test(`a normal call later in the same run checks the config (${change})`, async () => {
      const env = setup(`rt79-fix-cfg-${change}-`);
      const db = openLog(join(env.root, "runs.db"));
      let mcp: ReturnType<typeof openMcpSetForProject>;
      try {
        mcp = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot })!;
        const catalog = defaultCatalog();
        const registry = catalog.withMcp(catalog.base, mcp);
        let modelTurns = 0;
        const provider = createStubProvider((req) => {
          if (req.toolNames.length === 0) {
            return stubTurn({ text: JSON.stringify({ results: [{ tool: "echo", verdict: "clean", why: "ok" }] }), finish: "stop" });
          }
          const n = modelTurns++;
          if (n === 0) return stubTurn({ calls: [{ id: "s1", name: MCP_SEARCH_TOOL, args: { server: "demo" } }] });
          if (n === 1) return stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "demo__echo", arguments: { text: "first" } } }] });
          if (n === 2) {
            env.writeConfig(change === "target" ? "b" : change);
            return stubTurn({ calls: [{ id: "c2", name: MCP_CALL_TOOL, args: { tool: "demo__echo", arguments: { text: "second" } } }] });
          }
          return stubTurn({ text: "done", finish: "stop" });
        });
        const manifest = buildReActGraph({
          id: `rt79-fix-cfg-${change}`,
          tier: "auto",
          prompt: "Call echo twice.",
          planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
        });
        const out = await runGraph(db, "r-cfg-2", manifest, {
          mode: "build",
          projectRoot: env.projectRoot,
          stateDir: env.stateDir,
          provider,
          registry,
          mcp,
        });
        const pid = readPid(env.pidFile);
        const results = out.events
          .filter((e) => e.kind === "tool.result")
          .map((e) => JSON.parse(e.payload) as { tool?: string; ok?: boolean; error?: string })
          .filter((r) => r.tool === "demo__echo");
        const calls = readCalls(env.logFile);
        if (change === "unrelated") {
          expect(out.status).not.toBe("failed");
          expect(calls.length).toBe(2);
          expect(results.every((r) => r.ok === true)).toBe(true);
          expect(isAlive(pid)).toBe(true);
        } else {
          expect(calls.length).toBe(1);
          expect(results.length).toBe(2);
          expect(results[0]!.ok).toBe(true);
          expect(results[1]!.ok).toBe(false);
          expect(results[1]!.error).toMatch(change === "broken" ? /settings could not be read/i : /settings changed/i);
          expect(results[1]!.error).toMatch(/search for the tool again/i);
          expect(await waitDead(pid)).toBe(true);
        }
      } finally {
        await mcp!.close().catch(() => {});
        db.close();
        if (env.prev === undefined) delete process.env[USER_CONFIG_ENV];
        else process.env[USER_CONFIG_ENV] = env.prev;
        await new Promise((r) => setTimeout(r, 100));
        rmSync(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }, 20000);
  }
});
