import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import type { Verdict } from "../src/gateway/chain-types.ts";
import { MCP_REVIEW_LINE } from "../src/gateway/review/prompt.ts";
import { runReviewer } from "../src/gateway/review/index.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL } from "../src/mcp/types.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { Provider } from "../src/providers/types.ts";
import { mcpOutsideItemsForState, openMcpSetForProject } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const FIXTURE = resolve(import.meta.dir, "fixtures/mcp/server.mjs");
const HUMAN_ADMIN = { clientId: "human-1", name: "owner", kind: "human" as const, scopes: ["admin"] };

const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];
const savedEnv = new Map<string, string | undefined>();
function setTempEnvVar(name: string, value: string): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  process.env[name] = value;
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

function readJsonLines(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("rt79 fix resource reviewer cache", () => {
  test("resource reads are reviewed as server calls and an allow is not reused", async () => {
    const root = mkdtempSync(join(tmpdir(), "rt79-fix-res-"));
    dirs.push(root);
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    const logFile = join(root, "server.log");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;
    const logEnv = "RT79_FIX_RES_LOG";
    setTempEnvVar(logEnv, logFile);
    writeFileSync(
      userPath,
      JSON.stringify({
        mcp: {
          servers: {
            demo: {
              command: process.execPath,
              args: [FIXTURE],
              env: { MCP_FIXTURE_LOG: `\${${logEnv}}` },
            },
          },
        },
      }),
    );
    const approvals = new OutsideApprovals(stateDir);
    for (const item of mcpOutsideItemsForState(stateDir, projectRoot)) {
      approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);
    }
    const mcp = openMcpSetForProject({ stateDir, projectRoot })!;
    const catalog = defaultCatalog();
    const registry = catalog.withMcp(catalog.base, mcp);
    const db = openLog(join(root, "runs.db"));
    try {
      const allowReview = stubTurn({
        text: JSON.stringify({ verdict: "allow", reason: "user asked for the readme", asked: true, cutMatters: false }),
        finish: "stop",
      });
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "s1", name: MCP_SEARCH_TOOL, args: { server: "demo" } }] }),
        stubTurn({ text: JSON.stringify({ results: [{ tool: "echo", verdict: "clean", why: "ok" }] }), finish: "stop" }),
        stubTurn({ calls: [{ id: "r1", name: MCP_CALL_TOOL, args: { tool: "demo__resource", arguments: { uri: "fixture://readme" } } }] }),
        allowReview,
        stubTurn({ calls: [{ id: "r2", name: MCP_CALL_TOOL, args: { tool: "demo__resource", arguments: { uri: "fixture://readme" } } }] }),
        allowReview,
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "rt79-fix-res-cache",
        prompt: "Read the readme twice.",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const out = await runGraph(db, "r-res-cache", manifest, {
        mode: "build",
        smart: true,
        attended: true,
        projectRoot,
        stateDir,
        provider,
        registry,
        mcp,
        model: "m",
      });
      const reviewed = out.events
        .filter((e) => e.kind === "approval.reviewed")
        .map((e) => JSON.parse(e.payload) as { verdict?: string; cacheHit?: boolean });
      const reads = readJsonLines(logFile).filter((m) => m["method"] === "resources/read");
      const reviews = provider.requests
        .map((r) => r.body as { messages: { role: string; content: string }[] })
        .filter((body) => body.messages[0]!.content.includes("You review one proposed tool call"));
      expect(reviewed.length).toBe(2);
      expect(reviewed.every((r) => r.cacheHit !== true)).toBe(true);
      expect(reads.length).toBe(2);
      expect(reviews.length).toBe(2);
      for (const body of reviews) {
        expect(body.messages[0]!.content).toContain(MCP_REVIEW_LINE);
        expect(body.messages[1]!.content).toContain("server: demo");
        expect(body.messages[1]!.content).toContain("fixture://readme");
      }
    } finally {
      await mcp.close();
      db.close();
    }
  }, 20000);

  test("a normal tool call keeps its cached allow while a cached ask is reused for an MCP call", async () => {
    const db = openLog(":memory:");
    startRun(db, "r-cache");
    try {
      const roots = mkdtempSync(join(tmpdir(), "rt79-fix-review-cache-"));
      dirs.push(roots);
      const projectRoot = join(roots, "project");
      mkdirSync(projectRoot, { recursive: true });
      const verdict = (): Verdict => ({
        verdict: "ask",
        reason: "needs review",
        abs: undefined,
        inProjectRoot: true,
        effectiveEffectClass: "network_call",
        classification: { effectClass: "network_call", readOnly: false, grantKey: "run_cmd", outsideWrite: false, runsProjectCode: false },
        reversibility: "reversible",
        permission: { mode: "smart", category: "writeProject", value: "review", source: "default" },
        askScope: "always_ask_class",
      });
      let plainCalls = 0;
      const plainAllow: Provider = {
        id: "stub",
        capabilities: { streaming: false, streamingToolCalls: false, passBack: "none" },
        async *send() {
          plainCalls++;
          for (const e of stubTurn({ text: JSON.stringify({ verdict: "allow", reason: "ordinary call" }), finish: "stop" })) yield e;
        },
      };
      const base = {
        db,
        runId: "r-cache",
        sessionId: "s-cache",
        model: "m",
        verdict: verdict(),
        tool: "run_cmd",
        args: { command: "echo hi" },
        todo: [],
        nodeId: "n1",
        proposalEventId: 1,
        projectRoot,
      };
      const first = await runReviewer({ ...base, provider: plainAllow });
      const second = await runReviewer({ ...base, provider: plainAllow });
      expect(first.verdict).toBe("allow");
      expect(second.verdict).toBe("allow");
      expect(plainCalls).toBe(1);

      let mcpCalls = 0;
      const mcpAsk: Provider = {
        id: "stub",
        capabilities: { streaming: false, streamingToolCalls: false, passBack: "none" },
        async *send() {
          mcpCalls++;
          for (const e of stubTurn({ text: JSON.stringify({ verdict: "ask", reason: "not sure" }), finish: "stop" })) yield e;
        },
      };
      const mcpBase = { ...base, tool: "github__list_issues", args: { repo: "a/b" }, mcpCall: true };
      const mcpFirst = await runReviewer({ ...mcpBase, provider: mcpAsk });
      const mcpSecond = await runReviewer({ ...mcpBase, provider: mcpAsk });
      expect(mcpFirst.verdict).toBe("ask");
      expect(mcpSecond.verdict).toBe("ask");
      expect(mcpCalls).toBe(1);
      const rows = db
        .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'approval.reviewed' ORDER BY id ASC")
        .all("r-cache") as { payload: string }[];
      const payloads = rows.map((r) => JSON.parse(r.payload) as { verdict?: string; cacheHit?: boolean });
      expect(payloads.map((p) => [p.verdict, p.cacheHit])).toEqual([
        ["allow", false],
        ["allow", true],
        ["ask", false],
        ["ask", true],
      ]);
    } finally {
      db.close();
    }
  });
});
