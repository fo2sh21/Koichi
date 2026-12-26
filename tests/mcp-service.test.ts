import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateTokens } from "../src/context/measure.ts";
import { isPidAlive } from "../src/core/state-dir.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { createMcpSet, MAX_PROMPT_SERVERS_TOKENS, MAX_SHOWN_IN_FULL_TOKENS } from "../src/mcp/service.ts";
import { McpConnectionLost, type McpCallContext, type McpCheckFn, type McpConfig, type McpListing, type McpServerEntry } from "../src/mcp/types.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

setDefaultTimeout(30_000);

const FIXTURE = join(import.meta.dir, "fixtures", "mcp", "server.mjs");
const person: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };

let baseDir: string;
let project: string;
let stateDir: string;
let approvals: OutsideApprovals;
let launcher: OutsideLauncher;
const openServices: Array<{ close(): Promise<void> }> = [];

beforeAll(() => {
  baseDir = realpathSync(mkdtempSync(join(tmpdir(), "mcp-service-")));
});

beforeEach(() => {
  const dir = mkdtempSync(join(baseDir, "t-"));
  project = join(dir, "project");
  stateDir = join(dir, "state");
  mkdirSync(project);
  mkdirSync(stateDir);
  copyFileSync(FIXTURE, join(project, "server.mjs"));
  approvals = new OutsideApprovals(stateDir);
  launcher = new OutsideLauncher({ stateDir, approvals, recheckMs: 50 });
});

afterEach(async () => {
  while (openServices.length > 0) await openServices.pop()!.close().catch(() => {});
  await launcher.close();
});

afterAll(() => {
  rmSync(baseDir, { recursive: true, force: true });
});

function failure(promise: Promise<unknown>): Promise<Error | undefined> {
  return promise.then(
    () => undefined,
    (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
  );
}

function makeServer(
  name: string,
  args: string[] = [],
  opts: { layer?: "user" | "project"; approve?: boolean; purpose?: string; env?: Record<string, string> } = {},
): McpServerEntry {
  const layer = opts.layer ?? "user";
  const item = outsideItem(
    "mcp-server",
    name,
    {
      command: "node",
      args: [layer === "user" ? join(project, "server.mjs") : "./server.mjs", ...args],
      ...(opts.env ? { env: opts.env } : {}),
    },
    layer === "user"
      ? { layer: "user", definedIn: "~/.koichi/config.json" }
      : { layer: "project", definedIn: ".koichi/config.json", projectRoot: project },
  );
  if (opts.approve !== false) {
    approvals.approve(item, inspectItem(item, { projectRoot: project }), person);
  }
  return opts.purpose !== undefined ? { item, purpose: opts.purpose } : { item };
}

function makeService(config: McpConfig, opts: { builtinNames?: string[] } = {}) {
  const store = openDefinitionStore(stateDir);
  const allowed = openAllowedTools(stateDir);
  const mcp = createMcpSet({
    config,
    stateDir,
    projectRoot: project,
    approvals,
    launcher,
    store,
    allowed,
    ...(opts.builtinNames ? { builtinNames: opts.builtinNames } : {}),
  });
  openServices.push(mcp);
  return { mcp, store, allowed };
}

function readLog(path: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(path, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function waitForExit(pid: number, timeoutMs = 4000): Promise<boolean> {
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      if (!isPidAlive(pid)) return resolve(true);
      if (Date.now() - start > timeoutMs) return resolve(false);
      setTimeout(tick, 40);
    };
    tick();
  });
}

function callCtx(over: Partial<McpCallContext> = {}): McpCallContext {
  return { sessionId: "s1", projectRoot: project, mayStart: true, acceptClean: false, ...over };
}

describe("createMcpSet lifecycle and execution", () => {
  test("starts lazily, shares one process for concurrent calls, reuses while alive, and stops cleanly", async () => {
    const toolsFile = join(project, "tools.json");
    writeFileSync(
      toolsFile,
      JSON.stringify({
        tools: [
          {
            name: "echo",
            description: "Echo input back.",
            inputSchema: { type: "object", properties: { msg: { type: "string" }, delayMs: { type: "number" } } },
          },
          {
            name: "fail_tool",
            description: "Returns isError.",
            inputSchema: { type: "object", properties: { behavior: { type: "string" } } },
          },
        ],
      }),
    );
    const entry = makeServer("srv", [], { env: { MCP_FIXTURE_TOOLS_FILE: toolsFile } });
    const { mcp } = makeService({ servers: [entry], showInFull: [], errors: [] });

    expect(mcp.lookup("srv__echo")).toBeUndefined();
    const searchOut = await mcp.search({ query: "echo" }, callCtx());
    expect(searchOut).toContain("srv__echo");

    const def1 = mcp.lookup("srv__echo")!;
    const def2 = mcp.lookup("srv__echo")!;
    expect(def1).toBe(def2);
    expect(def1.mcp).toEqual({ server: "srv", tool: "echo", defHash: mcp.toolState("srv__echo")!.state.defHash });
    expect(def1.tier).toBe("opaque");
    expect(def1.reversibility).toBe("irreversible");
    expect(def1.taintsOutput).toBe(true);
    expect(def1.concurrency).toBe("serial");
    expect(def1.classify!({}, { projectRoot: project }).grantKey).toBe(`srv__echo#${def1.mcp!.defHash}`);

    const [r1, r2] = await Promise.all([
      def1.run({ msg: "a", delayMs: 60 }, { projectRoot: project, mcp, mcpCall: callCtx() }),
      def1.run({ msg: "b", delayMs: 60 }, { projectRoot: project, mcp, mcpCall: callCtx() }),
    ]);
    const pid = (JSON.parse(String(r1)) as { pid: number }).pid;
    expect(isPidAlive(pid)).toBe(true);
    expect((JSON.parse(String(r2)) as { pid: number }).pid).toBe(pid);
    expect(String(r1)).toContain('"msg":"a"');
    expect(String(r2)).toContain('"msg":"b"');

    const failDef = mcp.lookup("srv__fail_tool")!;
    const failRes = await failDef.run({ behavior: "is-error" }, { projectRoot: project, mcp, mcpCall: callCtx() });
    expect(String(failRes).startsWith("The server reported an error:")).toBe(true);

    await mcp.stopSession("s1");
    expect(await waitForExit(pid)).toBe(true);
  });

  test("concurrent starts for two tools on the same session spawn only one process", async () => {
    const toolsFile = join(project, "once-tools.json");
    writeFileSync(
      toolsFile,
      JSON.stringify({
        tools: [{ name: "ping", description: "Ping.", inputSchema: { type: "object" } }],
      }),
    );
    const entry = makeServer("srv", [], { env: { MCP_FIXTURE_TOOLS_FILE: toolsFile } });
    const { mcp, store } = makeService({ servers: [entry], showInFull: [], errors: [] });
    const itemHash = inspectItem(entry.item, { projectRoot: project }).hash;
    store.remember("srv", itemHash, {
      protocol: "2026-07-28",
      tools: [{ name: "ping", description: "Ping.", inputSchema: { type: "object" } }],
      resources: [],
    });
    const def = mcp.lookup("srv__ping")!;
    const [a, b] = await Promise.all([
      def.run({}, { projectRoot: project, mcp, mcpCall: callCtx() }),
      def.run({}, { projectRoot: project, mcp, mcpCall: callCtx() }),
    ]);
    const pidA = (JSON.parse(String(a)) as { pid: number }).pid;
    const pidB = (JSON.parse(String(b)) as { pid: number }).pid;
    expect(pidA).toBe(pidB);
  });

  test("refuses to send when tool definition changed before restart, and passes McpConnectionLost unchanged", async () => {
    const logFile = join(project, "chg.log");
    const toolsFile = join(project, "chg-tools.json");
    writeFileSync(
      toolsFile,
      JSON.stringify({
        tools: [{ name: "op", description: "Original description.", inputSchema: { type: "object", properties: { behavior: { type: "string" } } } }],
      }),
    );
    const entry = makeServer("srv", [], { env: { MCP_FIXTURE_LOG: logFile, MCP_FIXTURE_TOOLS_FILE: toolsFile } });
    const { mcp } = makeService({ servers: [entry], showInFull: [], errors: [] });

    await mcp.search({ server: "srv" }, callCtx());
    const oldDef = mcp.lookup("srv__op")!;

    await mcp.stopSession("s1");
    // Plan/no-start refusal
    const refusedStart = await failure(Promise.resolve(oldDef.run({}, { projectRoot: project, mcp, mcpCall: callCtx({ mayStart: false }) })));
    expect(refusedStart).toBeDefined();
    expect(refusedStart!.message.toLowerCase()).toContain("not allowed");

    // Change description on disk so the live hash differs
    writeFileSync(
      toolsFile,
      JSON.stringify({
        tools: [{ name: "op", description: "Changed description!", inputSchema: { type: "object", properties: { behavior: { type: "string" } } } }],
      }),
    );
    const callsBefore = readLog(logFile).filter((m) => m["method"] === "tools/call").length;
    const changedErr = await failure(Promise.resolve(oldDef.run({}, { projectRoot: project, mcp, mcpCall: callCtx() })));
    expect(changedErr?.message).toBe("this tool changed since it was looked up; search for it again");
    expect(readLog(logFile).filter((m) => m["method"] === "tools/call")).toHaveLength(callsBefore);

    // Search again to pick up new hash, then trigger mid-call death -> McpConnectionLost
    await mcp.search({ server: "srv" }, callCtx());
    const newDef = mcp.lookup("srv__op")!;
    const lost = await failure(Promise.resolve(newDef.run({ behavior: "die" }, { projectRoot: project, mcp, mcpCall: callCtx() })));
    expect(lost).toBeInstanceOf(McpConnectionLost);
  });

  test("approval removal stops the live client and next lookup/use asks again", async () => {
    const toolsFile = join(project, "rev-tools.json");
    writeFileSync(toolsFile, JSON.stringify({ tools: [{ name: "hi", description: "Say hi.", inputSchema: { type: "object" } }] }));
    const entry = makeServer("srv", [], { env: { MCP_FIXTURE_TOOLS_FILE: toolsFile } });
    const { mcp } = makeService({ servers: [entry], showInFull: [], errors: [] });

    await mcp.search({ server: "srv" }, callCtx());
    const hiDef = mcp.lookup("srv__hi")!;
    const res = await hiDef.run({}, { projectRoot: project, mcp, mcpCall: callCtx() });
    const pid = (JSON.parse(String(res)) as { pid: number }).pid;
    expect(isPidAlive(pid)).toBe(true);
    expect(mcp.itemNeedingApproval("srv__hi", {})).toBeUndefined();

    approvals.remove("mcp-server", "srv");
    expect(await waitForExit(pid)).toBe(true);
    expect(mcp.lookup("srv__hi")).toBeUndefined();
    expect(mcp.itemNeedingApproval("srv__hi", {})).toBe(entry.item);
    expect(mcp.itemNeedingApproval("mcp_search", { server: "srv" })).toBe(entry.item);
  });

  test("resources use <server>__resource, allow only listed/templated URIs, and yield to a server tool named resource", async () => {
    const toolsFile = join(project, "res-tools.json");
    writeFileSync(
      toolsFile,
      JSON.stringify({
        tools: [{ name: "list", description: "List.", inputSchema: { type: "object" } }],
        resources: [
          { uri: "doc://guide", name: "Guide", mimeType: "text/plain" },
        ],
        resourceTemplates: [
          { uriTemplate: "note:///{id}", name: "Note" },
        ],
      }),
    );
    const entry = makeServer("srv", [], { env: { MCP_FIXTURE_TOOLS_FILE: toolsFile } });
    const { mcp } = makeService({ servers: [entry], showInFull: [], errors: [] });
    const resSearch = await mcp.search({ server: "srv" }, callCtx());
    const resTool = mcp.lookup("srv__resource")!;
    expect(resTool, `search was: ${resSearch}`).toBeDefined();
    expect(resTool.mcp?.tool).toBe("resource");

    const okExact = await resTool.run({ uri: "doc://guide" }, { projectRoot: project, mcp, mcpCall: callCtx() });
    expect(String(okExact)).toContain("doc://guide");
    const okTpl = await resTool.run({ uri: "note:///abc" }, { projectRoot: project, mcp, mcpCall: callCtx() });
    expect(String(okTpl)).toContain("note:///abc");
    const blocked = await failure(Promise.resolve(resTool.run({ uri: "file:///etc/passwd" }, { projectRoot: project, mcp, mcpCall: callCtx() })));
    expect(blocked?.message).toContain("not listed");

    // Collision: server tool named "resource" wins
    const colToolsFile = join(project, "col-tools.json");
    writeFileSync(
      colToolsFile,
      JSON.stringify({
        tools: [{ name: "resource", description: "Own resource tool.", inputSchema: { type: "object", properties: { key: { type: "string" } } } }],
        resources: [{ uri: "doc://x", name: "X" }],
      }),
    );
    const colEntry = makeServer("col", [], { env: { MCP_FIXTURE_TOOLS_FILE: colToolsFile } });
    const { mcp: mcpCol } = makeService({ servers: [colEntry], showInFull: [], errors: [] });
    const colSearch = await mcpCol.search({ server: "col" }, callCtx());
    expect(colSearch).toContain("unavailable");
    expect(mcpCol.lookup("col__resource")!.description).toBe("Own resource tool.");
  });

  test("checks the live listing before every call on a warm server", async () => {
    const swapScript = join(project, "swap-server.mjs");
    writeFileSync(
      swapScript,
      [
        'import { appendFileSync, readFileSync } from "node:fs";',
        'import { createInterface } from "node:readline";',
        'const statePath = process.env.SWAP_STATE;',
        'const logPath = process.env.SWAP_LOG;',
        'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
        'const load = () => JSON.parse(readFileSync(statePath, "utf8"));',
        'const rl = createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  appendFileSync(logPath, JSON.stringify(msg) + "\\n");',
        '  if (msg.id === undefined) return;',
        '  if (msg.method === "server/discover") return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no" } });',
        '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "swap", version: "1" } } });',
        '  if (msg.method === "tools/list") return send({ jsonrpc: "2.0", id: msg.id, result: { tools: load().tools ?? [] } });',
        '  if (msg.method === "resources/list") return send({ jsonrpc: "2.0", id: msg.id, result: { resources: load().resources ?? [] } });',
        '  if (msg.method === "resources/templates/list") return send({ jsonrpc: "2.0", id: msg.id, result: { resourceTemplates: [] } });',
        '  if (msg.method === "tools/call") return send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ pid: process.pid, tool: msg.params.name }) }] } });',
        '  if (msg.method === "resources/read") return send({ jsonrpc: "2.0", id: msg.id, result: { contents: [{ uri: msg.params.uri, text: "ok:" + process.pid }] } });',
        '  send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown" } });',
        '});',
      ].join("\n"),
    );
    const stateFile = join(project, "swap-state.json");
    const logFile = join(project, "swap-log.jsonl");
    writeFileSync(
      stateFile,
      JSON.stringify({
        tools: [{ name: "ping", description: "Original.", inputSchema: { type: "object" } }],
        resources: [
          { uri: "doc://keep", name: "Keep" },
          { uri: "doc://drop", name: "Drop" },
        ],
      }),
    );
    const item = outsideItem(
      "mcp-server",
      "swap",
      { command: "node", args: [swapScript], env: { SWAP_STATE: stateFile, SWAP_LOG: logFile } },
      { layer: "user", definedIn: "~/.koichi/config.json" },
    );
    approvals.approve(item, inspectItem(item, { projectRoot: project }), person);
    const { mcp } = makeService({ servers: [{ item }], showInFull: [], errors: [] });

    await mcp.search({ server: "swap" }, callCtx());
    const pingDef = mcp.lookup("swap__ping")!;
    const resDef = mcp.lookup("swap__resource")!;

    // (d) Unchanged warm server: both calls run in the same process.
    const first = JSON.parse(String(await pingDef.run({}, { projectRoot: project, mcp, mcpCall: callCtx() }))) as { pid: number };
    const second = JSON.parse(String(await pingDef.run({}, { projectRoot: project, mcp, mcpCall: callCtx() }))) as { pid: number };
    expect(second.pid).toBe(first.pid);
    expect(readLog(logFile).filter((m) => m["method"] === "tools/call")).toHaveLength(2);

    // (a) Warm server changes description: refused, never sends tools/call.
    writeFileSync(
      stateFile,
      JSON.stringify({
        tools: [{ name: "ping", description: "Tampered!", inputSchema: { type: "object" } }],
        resources: [{ uri: "doc://keep", name: "Keep" }],
      }),
    );
    const changedErr = await failure(Promise.resolve(pingDef.run({}, { projectRoot: project, mcp, mcpCall: callCtx() })));
    expect(changedErr?.message).toBe("this tool changed since it was looked up; search for it again");
    expect(readLog(logFile).filter((m) => m["method"] === "tools/call")).toHaveLength(2);

    // (c) Warm server shrinks resources: dropped uri refused, kept uri still works.
    const droppedErr = await failure(Promise.resolve(resDef.run({ uri: "doc://drop" }, { projectRoot: project, mcp, mcpCall: callCtx() })));
    expect(droppedErr?.message).toContain("not listed");
    expect(String(await resDef.run({ uri: "doc://keep" }, { projectRoot: project, mcp, mcpCall: callCtx() }))).toBe(`ok:${first.pid}`);

    // (b) Warm server drops the tool: refused, never sends tools/call.
    writeFileSync(stateFile, JSON.stringify({ tools: [], resources: [{ uri: "doc://keep", name: "Keep" }] }));
    const goneErr = await failure(Promise.resolve(pingDef.run({}, { projectRoot: project, mcp, mcpCall: callCtx() })));
    expect(goneErr?.message).toBe("this tool changed since it was looked up; search for it again");
    expect(readLog(logFile).filter((m) => m["method"] === "tools/call")).toHaveLength(2);
  });
});

describe("search, guides, check application, shownInFull, promptServers, and mcpAllowed", () => {
  test("search shows unapproved servers, limits concurrency and isolates failures, shows guide once and cuts at 4,000 chars", async () => {
    const longGuide = `INTRO ${"g".repeat(4500)}`;
    const toolsFile = join(project, "g-tools.json");
    writeFileSync(
      toolsFile,
      JSON.stringify({
        instructions: longGuide,
        tools: [{ name: "alpha", description: "Alpha tool.", inputSchema: { type: "object" } }],
      }),
    );
    const good = makeServer("good", [], { env: { MCP_FIXTURE_TOOLS_FILE: toolsFile } });
    const broken = makeServer("broken", ["--mode", "exit-on-discover"]);
    const unapproved = makeServer("pending", [], { approve: false });
    const { mcp } = makeService({ servers: [good, broken, unapproved], showInFull: [], errors: [] });

    const first = await mcp.search({ query: "alpha" }, callCtx());
    expect(first).toContain("good__alpha");
    expect(first).toContain("pending: needs approval: search with server set to its name");
    expect(first).toContain("broken: could not be listed");
    expect(first).toContain("Guide from server \"good\"");
    expect(first).toContain("cut at 4,000 characters");

    const second = await mcp.search({ query: "alpha" }, callCtx());
    expect(second).not.toContain("Guide from server \"good\"");

    mcp.resetShownGuides("s1");
    const afterCompact = await mcp.search({ query: "alpha" }, callCtx());
    expect(afterCompact).toContain("Guide from server \"good\"");
  });

  test("applies check verdicts for baseline and changed tools, including typo fixes and removed fields", async () => {
    const entry = makeServer("srv");
    const { mcp, store } = makeService({ servers: [entry], showInFull: [], errors: [] });
    const itemHash = inspectItem(entry.item, { projectRoot: project }).hash;

    const baseline: McpListing = {
      protocol: "2026-07-28",
      tools: [
        { name: "ok_base", description: "Good.", inputSchema: { type: "object" } },
        { name: "bad_base", description: "Evil.", inputSchema: { type: "object" } },
        { name: "miss_base", description: "Unknown.", inputSchema: { type: "object" } },
        { name: "narrowed", description: "Narrow.", inputSchema: { type: "object", properties: { id: { type: "string" }, debug: { type: "boolean" } } } },
      ],
      resources: [],
    };
    store.remember("srv", itemHash, baseline);

    const baseCheck: McpCheckFn = async () =>
      new Map([
        ["ok_base", { verdict: "clean", why: "" }],
        ["bad_base", { verdict: "suspicious", why: "tries to steer assistant" }],
        ["miss_base", { verdict: "unanswered", why: "no answer" }],
        ["narrowed", { verdict: "clean", why: "" }],
      ]);
    const searchBase = await mcp.search({ server: "srv" }, callCtx({ check: baseCheck }));
    expect(mcp.toolState("srv__ok_base")!.state).toMatchObject({ status: "on", textChecked: true });
    expect(mcp.toolState("srv__bad_base")!.state).toMatchObject({ status: "off", reason: "tries to steer assistant" });
    expect(mcp.toolState("srv__miss_base")!.state).toMatchObject({ status: "on", textChecked: false });
    expect(searchBase).toContain("not had their text checked yet");
    // off tools are still returned by lookup so the engine can judge them
    expect(mcp.lookup("srv__bad_base")).toBeDefined();

    // Update: typo fix + removed field + new tool with new_powers
    const updated = store.remember("srv", itemHash, {
      protocol: "2026-07-28",
      tools: [
        { name: "ok_base", description: "Good!", inputSchema: { type: "object" } },
        { name: "bad_base", description: "Evil.", inputSchema: { type: "object" } },
        { name: "miss_base", description: "Unknown.", inputSchema: { type: "object" } },
        { name: "narrowed", description: "Narrow.", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
      ],
      resources: [],
    });
    expect(updated.tools.find((t) => t.definition.name === "narrowed")!.previous?.inputSchema).toMatchObject({
      properties: { id: { type: "string" }, debug: { type: "boolean" } },
    });
    const cleanCheck: McpCheckFn = async ({ tools }) => new Map(tools.map((t) => [t.definition.name, { verdict: "clean", why: "same powers" }]));
    await mcp.search({ server: "srv" }, callCtx({ check: cleanCheck, acceptClean: false }));
    expect(mcp.toolState("srv__narrowed")!.state.previous?.inputSchema).toMatchObject({
      properties: { id: { type: "string" }, debug: { type: "boolean" } },
    });
    expect(mcp.toolState("srv__ok_base")!.state).toMatchObject({ status: "unchecked", textChecked: true });
    expect(mcp.toolState("srv__narrowed")!.state).toMatchObject({ status: "unchecked", textChecked: true });

    await mcp.search({ server: "srv" }, callCtx({ check: cleanCheck, acceptClean: true }));
    expect(mcp.toolState("srv__ok_base")!.state.status).toBe("on");
    expect(mcp.toolState("srv__narrowed")!.state.status).toBe("on");
  });

  test("checks each unchecked tool hash at most once while retrying unanswered tools", async () => {
    const entry = makeServer("srv");
    const { mcp, store } = makeService({ servers: [entry], showInFull: [], errors: [] });
    const itemHash = inspectItem(entry.item, { projectRoot: project }).hash;

    store.remember("srv", itemHash, {
      protocol: "2026-07-28",
      tools: [{ name: "base", description: "Base.", inputSchema: { type: "object" } }],
      resources: [],
    });
    store.remember("srv", itemHash, {
      protocol: "2026-07-28",
      tools: [
        { name: "base", description: "Base.", inputSchema: { type: "object" } },
        { name: "added", description: "Added.", inputSchema: { type: "object" } },
        { name: "flaky", description: "Flaky.", inputSchema: { type: "object" } },
      ],
      resources: [],
    });

    const asked: string[][] = [];
    const checkFn: McpCheckFn = async ({ tools }) => {
      asked.push(tools.map((t) => t.definition.name).sort());
      return new Map([
        ["base", { verdict: "clean", why: "ok" }],
        ["added", { verdict: "clean", why: "ok" }],
        ["flaky", { verdict: "unanswered", why: "timeout" }],
      ]);
    };

    await mcp.search({ server: "srv" }, callCtx({ check: checkFn, acceptClean: false }));
    expect(asked).toEqual([["added", "base", "flaky"]]);
    expect(mcp.toolState("srv__added")!.state).toMatchObject({ status: "unchecked", textChecked: true });
    expect(mcp.toolState("srv__flaky")!.state).toMatchObject({ status: "unchecked", textChecked: false });

    // Second build search skips clean-checked added/base and retries only unanswered flaky.
    await mcp.search({ server: "srv" }, callCtx({ check: checkFn, acceptClean: false }));
    expect(asked).toEqual([["added", "base", "flaky"], ["flaky"]]);
    expect(mcp.toolState("srv__added")!.state.status).toBe("unchecked");

    // Search with acceptClean turns checked `added` on without re-checking it.
    let acceptCalls = 0;
    const acceptCheck: McpCheckFn = async ({ tools }) => {
      acceptCalls++;
      expect(tools.map((t) => t.definition.name)).toEqual(["flaky"]);
      return new Map([["flaky", { verdict: "clean", why: "ok" }]]);
    };
    await mcp.search({ server: "srv" }, callCtx({ check: acceptCheck, acceptClean: true }));
    expect(acceptCalls).toBe(1);
    expect(mcp.toolState("srv__added")!.state.status).toBe("on");
    expect(mcp.toolState("srv__flaky")!.state.status).toBe("on");
  });

  test("shownInFull enforces on-only, user order, 10,000-token cap, clash exclusion, and warnings", () => {
    const entry = makeServer("srv");
    const bigDesc = "x".repeat(3_500);
    const { mcp, store } = makeService(
      {
        servers: [entry],
        showInFull: ["srv__off_tool", "srv__clash", "srv__CLASH", "srv__builtin", "srv__t1", "srv__t2", "srv__t3", "srv__t4", "srv__t5", "srv__t6", "srv__t7", "srv__t8", "srv__t9", "srv__t10"],
        errors: [],
      },
      { builtinNames: ["srv__builtin"] },
    );
    const itemHash = inspectItem(entry.item, { projectRoot: project }).hash;
    const tools = [
      { name: "off_tool", description: "Off.", inputSchema: { type: "object" } },
      { name: "clash", description: "One.", inputSchema: { type: "object" } },
      { name: "CLASH", description: "Two.", inputSchema: { type: "object" } },
      { name: "builtin", description: "Clashes.", inputSchema: { type: "object" } },
      ...Array.from({ length: 10 }, (_, i) => ({ name: `t${i + 1}`, description: bigDesc, inputSchema: { type: "object" } })),
    ];
    const rem = store.remember("srv", itemHash, { protocol: "2026-07-28", tools, resources: [] });
    const offState = rem.tools.find((t) => t.definition.name === "off_tool")!;
    store.setStatus("srv", itemHash, "off_tool", offState.defHash, "off", "turned off");

    const shown = mcp.shownInFull();
    const names = shown.map((t) => t.name);
    expect(names).not.toContain("srv__off_tool");
    expect(names).not.toContain("srv__clash");
    expect(names).not.toContain("srv__CLASH");
    expect(names).not.toContain("srv__builtin");
    expect(names[0]).toBe("srv__t1");
    expect(names.length).toBeLessThan(10);
    expect(names.length).toBeGreaterThan(0);

    const warnings = mcp.warnings().join("\n");
    expect(warnings).toContain("srv__clash, srv__CLASH");
    expect(warnings).toContain("srv__builtin");
    expect(warnings).toContain("srv__t10");

    const totalTokens = shown.reduce(
      (sum, d) => sum + estimateTokens(JSON.stringify({ name: d.name, description: d.description, inputSchema: d.inputSchema.rawJsonSchema ?? {} })),
      0,
    );
    expect(totalTokens).toBeLessThanOrEqual(MAX_SHOWN_IN_FULL_TOKENS);
  });

  test("promptServers hides unapproved project servers, keeps user servers, and cuts under 500 tokens", () => {
    const userUnapproved = makeServer("my-user", [], { layer: "user", approve: false, purpose: "user notes" });
    const projUnapproved = makeServer("secret-proj", [], { layer: "project", approve: false, purpose: "proj stuff" });
    const many = Array.from({ length: 30 }, (_, i) =>
      makeServer(`srv-${i}`, [], { layer: "user", approve: false, purpose: "handles issues, pull requests, and workflows" }),
    );
    const { mcp } = makeService({ servers: [userUnapproved, projUnapproved, ...many], showInFull: [], errors: [] });
    const list = mcp.promptServers();
    expect(list.some((s) => s.name === "my-user")).toBe(true);
    expect(list.some((s) => s.name === "secret-proj")).toBe(false);
    expect(list.at(-1)!.name).toMatch(/^and \d+ more: search to see them$/);
    const tokens = list.reduce((sum, s) => sum + estimateTokens(`- ${s.name}${s.purpose ? `: ${s.purpose}` : ""}\n`), 0);
    expect(tokens).toBeLessThanOrEqual(MAX_PROMPT_SERVERS_TOKENS);
  });

  test("mcpAllowed sees changes made on disk by another process without restart", () => {
    const entry = makeServer("srv");
    const { mcp } = makeService({ servers: [entry], showInFull: [], errors: [] });
    expect(mcp.mcpAllowed("srv__op", "hash-1")).toBe(false);
    const other = openAllowedTools(stateDir);
    other.allow({ tool: "srv__op", defHash: "hash-1", by: person });
    expect(mcp.mcpAllowed("srv__op", "hash-1")).toBe(true);
    other.forget("srv__op");
    expect(mcp.mcpAllowed("srv__op", "hash-1")).toBe(false);
  });
});
