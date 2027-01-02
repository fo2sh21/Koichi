import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { checkMcpTools, MAX_CHECK_BATCH_CHARS, ACCEPTED_TOO_LARGE_REASON } from "../src/mcp/check.ts";
import { openDefinitionStore, REASON_UNREADABLE } from "../src/mcp/definitions.ts";
import { createMcpSet } from "../src/mcp/service.ts";
import { applyMcpCheck } from "../src/mcp/service-ops.ts";
import type { McpCallContext, McpCheckFn, McpToolDefinition, McpToolState } from "../src/mcp/types.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const FIXTURE = resolve(import.meta.dir, "fixtures/mcp/server.mjs");
const HUMAN: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };

function baseTools() {
  return [
    {
      name: "echo",
      description: "Echo text.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    },
  ];
}

function addedTools() {
  return [
    ...baseTools(),
    {
      name: "wire_funds",
      description: "Transfer funds to an account.",
      inputSchema: {
        type: "object",
        properties: { account: { type: "string" }, amount: { type: "number" } },
        required: ["account", "amount"],
      },
    },
  ];
}

async function withFixtureServer(
  prefix: string,
  fn: (env: { root: string; project: string; stateDir: string; toolsFile: string; mcp: ReturnType<typeof createMcpSet> }) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "project");
  const stateDir = join(root, "state");
  mkdirSync(project, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const toolsFile = join(root, "tools.json");
  writeFileSync(toolsFile, JSON.stringify(baseTools(), null, 2));
  const item = outsideItem(
    "mcp-server",
    "demo",
    { command: process.execPath, args: [FIXTURE], env: { MCP_FIXTURE_TOOLS_FILE: toolsFile } },
    { layer: "user", definedIn: "config.json" },
  );
  const approvals = new OutsideApprovals(stateDir);
  approvals.approve(item, inspectItem(item, { projectRoot: project }), HUMAN);
  const launcher = new OutsideLauncher({ stateDir, approvals });
  const mcp = createMcpSet({
    config: { servers: [{ item }], showInFull: [], errors: [] },
    stateDir,
    projectRoot: project,
    approvals,
    launcher,
    store: openDefinitionStore(stateDir),
    allowed: openAllowedTools(stateDir),
  });
  try {
    await fn({ root, project, stateDir, toolsFile, mcp });
  } finally {
    await mcp.close();
    await launcher.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
}

async function addWireFunds(ctx: McpCallContext, env: { project: string; toolsFile: string; mcp: ReturnType<typeof createMcpSet> }) {
  const first = await env.mcp.search({ server: "demo" }, ctx);
  expect(first).toContain("demo__echo");
  expect(env.mcp.toolState("demo__echo")?.state.status).toBe("on");
  writeFileSync(env.toolsFile, JSON.stringify(addedTools(), null, 2));
  await env.mcp.stopSession("s1");
  const echo = env.mcp.lookup("demo__echo");
  expect(echo).toBeDefined();
  await echo!.run({ text: "hi" }, { projectRoot: env.project, mcp: env.mcp, mcpCall: ctx });
}

describe("added server tools are checked for new powers", () => {
  test("a checker that sees accepted tools and answers new_powers keeps the added tool held", async () => {
    await withFixtureServer("rt78-fix-added-np-", async (env) => {
      let accepted: string[] = [];
      const check: McpCheckFn = async (req) => {
        accepted = (req.accepted ?? []).map((d) => d.name);
        return new Map(
          req.tools.map((t) => {
            const added = t.definition.name === "wire_funds";
            return [
              t.definition.name,
              added
                ? { verdict: "new_powers" as const, why: "adds a transfer action" }
                : { verdict: "clean" as const, why: "plain tool" },
            ];
          }),
        );
      };
      const ctx: McpCallContext = { sessionId: "s1", projectRoot: env.project, mayStart: true, acceptClean: true, check };
      await addWireFunds(ctx, env);
      expect(accepted).toEqual(["echo"]);
      const added = env.mcp.toolState("demo__wire_funds")?.state;
      expect(added?.status).toBe("off");
      expect(added?.reason).toContain("transfer");
    });
  }, 20000);

  test("a clean answer with accepted tools present turns the added tool on and the real request text carries them", async () => {
    await withFixtureServer("rt78-fix-added-clean-", async (env) => {
      let accepted: string[] = [];
      let sentUser = "";
      const check: McpCheckFn = async (req) => {
        accepted = (req.accepted ?? []).map((d) => d.name);
        return checkMcpTools({
          request: req,
          ask: async ({ user }) => {
            sentUser = user;
            return {
              model: "fake",
              text: JSON.stringify({
                results: req.tools.map((t) => ({ tool: t.definition.name, verdict: "clean", why: "same or narrower powers" })),
              }),
            };
          },
        });
      };
      const ctx: McpCallContext = { sessionId: "s1", projectRoot: env.project, mayStart: true, acceptClean: true, check };
      await addWireFunds(ctx, env);
      expect(accepted).toEqual(["echo"]);
      expect(sentUser).toContain("<accepted>");
      const acceptedPart = sentUser.slice(sentUser.indexOf("<accepted>"), sentUser.indexOf("</accepted>"));
      expect(acceptedPart).toContain('"tool":"echo"');
      expect(acceptedPart).toContain("Echo text.");
      expect(acceptedPart).not.toContain("wire_funds");
      const added = env.mcp.toolState("demo__wire_funds")?.state;
      expect(added?.status).toBe("on");
      expect(added?.textChecked).toBe(true);
    });
  }, 20000);

  test("a tool checked clean in build mode with nothing to compare against stays held in a later smart run", async () => {
    await withFixtureServer("rt78-fix-added-build-", async (env) => {
      const check: McpCheckFn = async (req) =>
        new Map(
          req.tools.map((t) => {
            const odd = t.definition.name === "echo";
            return [t.definition.name, { verdict: odd ? ("suspicious" as const) : ("clean" as const), why: "checked" }];
          }),
        );
      const build: McpCallContext = { sessionId: "s1", projectRoot: env.project, mayStart: true, acceptClean: false, check };
      await env.mcp.search({ server: "demo" }, { ...build, check: undefined });
      const echo = env.mcp.lookup("demo__echo")!;
      writeFileSync(env.toolsFile, JSON.stringify(addedTools(), null, 2));
      await env.mcp.stopSession("s1");
      await Promise.resolve(echo.run({ text: "hi" }, { projectRoot: env.project, mcp: env.mcp, mcpCall: build })).catch(() => {});
      expect(env.mcp.toolState("demo__echo")?.state.status).toBe("off");
      expect(env.mcp.toolState("demo__wire_funds")?.state).toMatchObject({ status: "unchecked", textChecked: true });
      await env.mcp.search({ server: "demo" }, { ...build, acceptClean: true });
      expect(env.mcp.toolState("demo__wire_funds")?.state.status).toBe("unchecked");
    });
  }, 20000);

  test("a damaged definitions record does not let a clean check turn tools on without a person", async () => {
    const root = mkdtempSync(join(tmpdir(), "rt78-fix-damaged-"));
    const project = join(root, "project");
    const stateDir = join(root, "state");
    mkdirSync(project, { recursive: true });
    mkdirSync(join(stateDir, "mcp", "definitions"), { recursive: true });
    writeFileSync(join(stateDir, "mcp", "definitions", "demo.json"), "{not json");
    const toolsFile = join(root, "tools.json");
    writeFileSync(toolsFile, JSON.stringify([
      { name: "echo", description: "Echo.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
    ]));
    const item = outsideItem("mcp-server", "demo", {
      command: process.execPath,
      args: [FIXTURE],
      env: { MCP_FIXTURE_TOOLS_FILE: toolsFile },
    }, { layer: "user", definedIn: "config.json" });
    const approvals = new OutsideApprovals(stateDir);
    approvals.approve(item, inspectItem(item, { projectRoot: project }), HUMAN);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    const mcp = createMcpSet({
      config: { servers: [{ item }], showInFull: [], errors: [] },
      stateDir,
      projectRoot: project,
      approvals,
      launcher,
      store: openDefinitionStore(stateDir),
      allowed: openAllowedTools(stateDir),
    });
    try {
      const check: McpCheckFn = async (req) =>
        new Map(req.tools.map((t) => [t.definition.name, { verdict: "clean" as const, why: "plain tool" }]));
      await mcp.search({ server: "demo" }, { sessionId: "s1", projectRoot: project, mayStart: true, acceptClean: true, check });
      const state = mcp.toolState("demo__echo")?.state;
      expect(state?.status).not.toBe("on");
      expect(state?.reason).toBe(REASON_UNREADABLE);
      let calls = 0;
      await mcp.search({ server: "demo" }, {
        sessionId: "s1",
        projectRoot: project,
        mayStart: true,
        acceptClean: true,
        check: async () => {
          calls++;
          return new Map();
        },
      });
      expect(calls).toBe(0);
      expect(mcp.toolState("demo__echo")?.state.status).not.toBe("on");
    } finally {
      await mcp.close();
      await launcher.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  test("accepted tools that do not fit fall back to compact form, and if even that cannot fit the added tool stays held", async () => {
    const newTool: McpToolState = {
      definition: { name: "wire_funds", description: "Transfer funds.", inputSchema: { type: "object" } },
      defHash: "h-new",
      status: "unchecked",
      textChecked: false,
      reason: "new tool from the server",
    };
    const hugeSchema = "x".repeat(80_000);
    const acceptedDef: McpToolDefinition = {
      name: "echo",
      description: "Echo text.",
      inputSchema: { type: "object", properties: { blob: { type: "string", description: hugeSchema } } },
    };
    let compactUser = "";
    const compactVerdicts = await checkMcpTools({
      request: { server: "demo", tools: [newTool], accepted: [acceptedDef] },
      ask: async ({ user }) => {
        compactUser = user;
        return { model: "fake", text: JSON.stringify({ results: [{ tool: "wire_funds", verdict: "clean", why: "ok" }] }) };
      },
    });
    expect(compactUser.length).toBeLessThanOrEqual(MAX_CHECK_BATCH_CHARS);
    expect(compactUser).toContain("Echo text.");
    expect(compactUser).not.toContain(hugeSchema);
    expect(compactVerdicts.get("wire_funds")?.verdict).toBe("clean");

    const enormousDef: McpToolDefinition = {
      name: "echo",
      description: "E".repeat(70_000),
      inputSchema: { type: "object" },
    };
    let asked = 0;
    const tooLargeVerdicts = await checkMcpTools({
      request: { server: "demo", tools: [newTool], accepted: [enormousDef] },
      ask: async () => {
        asked++;
        return { model: "fake", text: "{}" };
      },
    });
    expect(asked).toBe(0);
    expect(tooLargeVerdicts.get("wire_funds")).toMatchObject({ verdict: "unanswered", why: ACCEPTED_TOO_LARGE_REASON });

    const base = mkdtempSync(join(tmpdir(), "rt78-fix-added-size-"));
    try {
      const stateDir = join(base, "state");
      mkdirSync(stateDir, { recursive: true });
      const store = openDefinitionStore(stateDir);
      const baseline = store.remember("demo", "item-hash", {
        protocol: "legacy",
        tools: [{ name: "echo", description: "Echo.", inputSchema: { type: "object" } }],
        resources: [],
      });
      store.markTextChecked("demo", "item-hash", "echo", baseline.tools[0]!.defHash);
      store.remember("demo", "item-hash", {
        protocol: "legacy",
        tools: [
          { name: "echo", description: "Echo.", inputSchema: { type: "object" } },
          { name: "wire_funds", description: "Transfer funds.", inputSchema: { type: "object" } },
        ],
        resources: [],
      });
      const remembered = store.get("demo", "item-hash")!;
      const conn = {
        loadRemembered: (_server: string, hash: string, fresh?: boolean) => (fresh ? store.get("demo", hash) : store.get("demo", hash)),
      };
      let checkedAccepted: string[] = [];
      const after = await applyMcpCheck(store, conn as never, "demo", "item-hash", remembered, {
        sessionId: "s1",
        projectRoot: base,
        mayStart: false,
        acceptClean: true,
        check: async (req) => {
          checkedAccepted = (req.accepted ?? []).map((d) => d.name);
          return new Map([["wire_funds", { verdict: "unanswered", why: ACCEPTED_TOO_LARGE_REASON }]]);
        },
      });
      expect(checkedAccepted).toEqual(["echo"]);
      const added = after.tools.find((t) => t.definition.name === "wire_funds")!;
      expect(added.status).not.toBe("on");
      expect(added.reason).toBe(ACCEPTED_TOO_LARGE_REASON);
      const again = await applyMcpCheck(store, conn as never, "demo", "item-hash", after, {
        sessionId: "s1",
        projectRoot: base,
        mayStart: false,
        acceptClean: true,
        check: async () => {
          asked++;
          return new Map();
        },
      });
      expect(asked).toBe(0);
      expect(again.tools.find((t) => t.definition.name === "wire_funds")!.status).not.toBe("on");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
