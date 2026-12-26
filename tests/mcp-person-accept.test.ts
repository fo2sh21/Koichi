import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog } from "../src/core/event-log.ts";
import { loadMcpServers } from "../src/config/mcp.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { definitionFilePath, definitionHash, isAcceptedByPerson, openDefinitionStore } from "../src/mcp/definitions.ts";
import type { McpCallContext, McpCheckFn, McpListing, McpToolDefinition } from "../src/mcp/types.ts";
import { MCP_SEARCH_TOOL } from "../src/mcp/types.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { openMcpSetForProject } from "../src/runtime/mcp-home.ts";
import { runMcpCommand, type McpCommandIO } from "../src/runtime/mcp-command.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const dirs: string[] = [];
const savedEnv = process.env[USER_CONFIG_ENV];

afterEach(() => {
  if (savedEnv === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = savedEnv;
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tool(description: string): McpToolDefinition {
  return { name: "ping", description, inputSchema: { type: "object" } };
}

function listing(description: string): McpListing {
  return { protocol: "legacy", tools: [tool(description)], resources: [] };
}

function makeEnv() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-person-accept-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userConfig = join(base, "config.json");
  const serverProg = join(base, "dummy-server.mjs");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  writeFileSync(serverProg, "// never started\n");
  writeFileSync(userConfig, JSON.stringify({ mcp: { servers: { s: { command: serverProg, args: [] } } } }));
  process.env[USER_CONFIG_ENV] = userConfig;
  const cfg = loadMcpServers({ userPath: userConfig, projectRoot, warnings: [] });
  const entry = cfg.servers.find((candidate) => candidate.item.name === "s")!;
  const seen = inspectItem(entry.item, { projectRoot });
  new OutsideApprovals(stateDir).approve(entry.item, seen, {
    clientId: "tester",
    name: "Tester",
    kind: "human",
    scopes: ["admin"],
  });
  return { base, stateDir, projectRoot, userConfig, itemHash: seen.hash };
}

function interactive(answer = true): { io: McpCommandIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      interactive: true,
      confirm: async () => answer,
    },
  };
}

function changedTool(env: ReturnType<typeof makeEnv>, description = "Ping changed") {
  const store = openDefinitionStore(env.stateDir);
  store.remember("s", env.itemHash, listing("Ping old"));
  const remembered = store.remember("s", env.itemHash, listing(description));
  return { store, state: remembered.tools[0]!, defHash: remembered.tools[0]!.defHash };
}

function countingCheck(verdict: "clean" | "suspicious"): { check: McpCheckFn; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    check: async (req) => {
      calls++;
      return new Map(req.tools.map((t) => [t.definition.name, { verdict, why: verdict === "suspicious" ? "looks bad" : "" }]));
    },
  };
}

function searchCtx(env: ReturnType<typeof makeEnv>, check: McpCheckFn | undefined, acceptClean = true): McpCallContext {
  return {
    sessionId: "sess-1",
    projectRoot: env.projectRoot,
    mayStart: true,
    acceptClean,
    ...(check ? { check } : {}),
  };
}

describe("a person's acceptance survives the automatic check", () => {
  test("koichi mcp accept keeps the accepted definition on and the check does not run for it", async () => {
    const env = makeEnv();
    const { defHash } = changedTool(env);
    const cap = interactive();
    const res = await runMcpCommand(["accept", "s__ping"], { stateDir: env.stateDir, projectRoot: env.projectRoot, io: cap.io });
    expect(res.exitCode).toBe(0);
    const accepted = openDefinitionStore(env.stateDir).get("s", env.itemHash)!.tools[0]!;
    expect(accepted.status).toBe("on");
    expect(accepted.textChecked).toBe(false);
    expect(isAcceptedByPerson(accepted)).toBe(true);

    const mcp = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot, userPath: env.userConfig })!;
    const check = countingCheck("suspicious");
    const text = await mcp.search({ server: "s", query: "ping" }, searchCtx(env, check.check));
    expect(check.calls()).toBe(0);
    const after = mcp.toolState("s__ping")!.state;
    expect(after.defHash).toBe(defHash);
    expect(after.status).toBe("on");
    expect(after.textChecked).toBe(false);
    expect(isAcceptedByPerson(after)).toBe(true);
    expect(text).toContain("not had their text checked yet");
    await mcp.close();
  });

  test("a yes on the changed-tool card (service accept) and koichi mcp allow mark the person acceptance too", async () => {
    const cardEnv = makeEnv();
    const card = changedTool(cardEnv);
    const cardMcp = openMcpSetForProject({ stateDir: cardEnv.stateDir, projectRoot: cardEnv.projectRoot, userPath: cardEnv.userConfig })!;
    expect(cardMcp.accept("s__ping", card.defHash)).toBe(true);
    const cardState = cardMcp.toolState("s__ping")!.state;
    expect(cardState.status).toBe("on");
    expect(isAcceptedByPerson(cardState)).toBe(true);
    const cardCheck = countingCheck("suspicious");
    await cardMcp.search({ server: "s" }, searchCtx(cardEnv, cardCheck.check));
    expect(cardCheck.calls()).toBe(0);
    expect(cardMcp.toolState("s__ping")!.state.status).toBe("on");
    await cardMcp.close();

    const allowEnv = makeEnv();
    changedTool(allowEnv);
    const cap = interactive();
    const allowed = await runMcpCommand(["allow", "s__ping"], { stateDir: allowEnv.stateDir, projectRoot: allowEnv.projectRoot, io: cap.io });
    expect(allowed.exitCode).toBe(0);
    const allowedState = openDefinitionStore(allowEnv.stateDir).get("s", allowEnv.itemHash)!.tools[0]!;
    expect(allowedState.status).toBe("on");
    expect(isAcceptedByPerson(allowedState)).toBe(true);
    const allowMcp = openMcpSetForProject({ stateDir: allowEnv.stateDir, projectRoot: allowEnv.projectRoot, userPath: allowEnv.userConfig })!;
    const allowCheck = countingCheck("suspicious");
    await allowMcp.search({ server: "s" }, searchCtx(allowEnv, allowCheck.check));
    expect(allowCheck.calls()).toBe(0);
    expect(allowMcp.toolState("s__ping")!.state.status).toBe("on");
    await allowMcp.close();
  });

  test("a later definition with another hash is checked as usual and a clean check does not set the person mark", async () => {
    const env = makeEnv();
    const { store } = changedTool(env, "Ping v2");
    const mcp = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot, userPath: env.userConfig })!;
    const first = countingCheck("clean");
    await mcp.search({ server: "s" }, searchCtx(env, first.check));
    expect(first.calls()).toBe(1);
    const clean = mcp.toolState("s__ping")!.state;
    expect(clean.status).toBe("on");
    expect(clean.textChecked).toBe(true);
    expect(isAcceptedByPerson(clean)).toBe(false);

    const third = store.remember("s", env.itemHash, listing("Ping v3"));
    expect(third.tools[0]!.status).toBe("unchecked");
    expect(isAcceptedByPerson(third.tools[0]!)).toBe(false);
    const second = countingCheck("suspicious");
    await mcp.search({ server: "s" }, searchCtx(env, second.check));
    expect(second.calls()).toBe(1);
    const afterThird = mcp.toolState("s__ping")!.state;
    expect(afterThird.defHash).toBe(third.tools[0]!.defHash);
    expect(afterThird.status).toBe("off");
    expect(afterThird.reason).toBe("looks bad");
    await mcp.close();
  });

  test("returning to a definition a person accepted keeps the person mark by its hash", async () => {
    const env = makeEnv();
    const { store, defHash } = changedTool(env, "Ping v2");
    const mcp = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot, userPath: env.userConfig })!;
    expect(mcp.accept("s__ping", defHash)).toBe(true);
    store.remember("s", env.itemHash, listing("Ping v3"));
    const back = store.remember("s", env.itemHash, listing("Ping v2"));
    expect(back.tools[0]!.defHash).toBe(defHash);
    expect(back.tools[0]!.status).toBe("on");
    expect(back.tools[0]!.textChecked).toBe(false);
    expect(isAcceptedByPerson(back.tools[0]!)).toBe(true);
    const check = countingCheck("suspicious");
    await mcp.search({ server: "s" }, searchCtx(env, check.check));
    expect(check.calls()).toBe(0);
    expect(mcp.toolState("s__ping")!.state.status).toBe("on");
    await mcp.close();
  });

  test("an older definition file without the person field still loads and is checked as usual", async () => {
    const env = makeEnv();
    const oldDef = { name: "ping", description: "Old format.", inputSchema: { type: "object" } };
    const hash = definitionHash(oldDef);
    const path = definitionFilePath(env.stateDir, "s");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        items: [
          {
            remembered: {
              server: "s",
              itemHash: "old-item",
              protocol: "legacy",
              tools: [{ definition: oldDef, defHash: hash, status: "on", textChecked: false }],
              resources: [],
              at: "2026-01-01T00:00:00.000Z",
            },
            meta: [{ tool: "ping", on: [{ hash, textChecked: false, seq: 1 }], off: [] }],
          },
        ],
      }),
    );
    const loaded = openDefinitionStore(env.stateDir).get("s", "old-item")!;
    expect(loaded.tools[0]!.status).toBe("on");
    expect(loaded.tools[0]!.textChecked).toBe(false);
    expect(isAcceptedByPerson(loaded.tools[0]!)).toBe(false);
  });

  test("a non-interactive accept and an unattended run do not set the person mark", async () => {
    const env = makeEnv();
    changedTool(env);
    const cap = interactive();
    const refused = await runMcpCommand(["accept", "s__ping"], {
      stateDir: env.stateDir,
      projectRoot: env.projectRoot,
      io: { ...cap.io, interactive: false },
    });
    expect(refused.exitCode).toBe(1);
    expect(isAcceptedByPerson(openDefinitionStore(env.stateDir).get("s", env.itemHash)!.tools[0]!)).toBe(false);

    const mcp = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot, userPath: env.userConfig })!;
    const catalog = defaultCatalog();
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "tc-1", name: MCP_SEARCH_TOOL, args: { server: "s" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const db = openLog(join(env.base, "runs.db"));
    try {
      await runGraph(db, "run-unattended", buildReActGraph({ id: "g1", prompt: "search s", maxIterations: 4 }), {
        mode: "build",
        smart: true,
        projectRoot: env.projectRoot,
        stateDir: env.stateDir,
        registry: catalog.withMcp(catalog.base, mcp),
        mcp,
        provider,
        model: "stub",
        attended: false,
        sessionId: "sess-u",
      });
    } finally {
      db.close();
    }
    const after = mcp.toolState("s__ping")!.state;
    expect(after.status).toBe("unchecked");
    expect(isAcceptedByPerson(after)).toBe(false);
    await mcp.close();
  });
});
