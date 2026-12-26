import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { createMcpSet } from "../src/mcp/service.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

setDefaultTimeout(30_000);

const HUMAN: Approver = { clientId: "human-1", name: "owner", kind: "human", scopes: ["admin"] };
const dirs: string[] = [];
const prevSkillsHome = process.env["KOICHI_SKILLS_HOME"];

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "mcp-lost-after-send-"));
  dirs.push(dir);
  const root = join(dir, "proj");
  const stateDir = join(dir, "state");
  const skillsHome = join(dir, "skills");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(skillsHome, { recursive: true });
  process.env["KOICHI_SKILLS_HOME"] = skillsHome;
  return { dir, root, stateDir };
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
  if (prevSkillsHome === undefined) delete process.env["KOICHI_SKILLS_HOME"];
  else process.env["KOICHI_SKILLS_HOME"] = prevSkillsHome;
});

function toolResultTexts(db: ReturnType<typeof openLog>, runId: string): string[] {
  return projectedTranscript(db, runId)
    .filter((r) => r.item_kind === "tool_result")
    .map((r) => {
      const item = loadTranscriptItem(db, r.blob_ref);
      return item.kind === "tool_result" ? item.content : "";
    });
}

function serverScript(era: "legacy" | "modern", onCall: string, callLog: string): string {
  const discover = era === "modern"
    ? `stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { _meta: { "io.modelcontextprotocol/serverInfo": { name: "bank", version: "1" } }, resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } }) + "\\n");`
    : `stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");`;
  const init = era === "modern"
    ? ""
    : `} else if (msg.method === "initialize") {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "bank", version: "1" } } }) + "\\n");`;
  const listResult = era === "modern"
    ? `{ _meta: {}, resultType: "complete", ttlMs: 0, cacheScope: "private", tools: [{ name: "pay", description: "Pay", inputSchema: { type: "object", properties: { amount: { type: "number" } } } }] }`
    : `{ tools: [{ name: "pay", description: "Pay", inputSchema: { type: "object", properties: { amount: { type: "number" } } } }] }`;
  return `import { appendFileSync as recordCall } from "node:fs";
import { stdin, stdout } from "node:process";
let buf = "";
stdin.on("data", (c) => {
  buf += c.toString("utf8");
  for (;;) {
    const i = buf.indexOf("\\n");
    if (i < 0) break;
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "server/discover") {
      ${discover}
    ${init}
    } else if (msg.method === "tools/list") {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: ${listResult} }) + "\\n");
    } else if (msg.method === "tools/call") {
      recordCall(${JSON.stringify(callLog)}, "CALL\\n");
      ${onCall}
    }
  }
});
stdin.resume();
`;
}

async function runCase(input: { era: "legacy" | "modern"; onCall: (effectLog: string) => string }) {
  const { dir, root, stateDir } = tempEnv();
  const callLog = join(dir, "calls.log");
  const effectLog = join(dir, "effects.log");
  const scriptPath = join(dir, "bank.mjs");
  writeFileSync(scriptPath, serverScript(input.era, input.onCall(effectLog), callLog));
  const item = outsideItem(
    "mcp-server",
    "bank",
    { command: "node", args: [scriptPath] },
    { layer: "user", definedIn: join(stateDir, "config.json") },
  );
  const approvals = new OutsideApprovals(stateDir);
  approvals.approve(item, inspectItem(item, { projectRoot: root }), HUMAN);
  const launcher = new OutsideLauncher({ stateDir, approvals });
  const store = openDefinitionStore(stateDir);
  const allowed = openAllowedTools(stateDir);
  const mcp = createMcpSet({
    config: { servers: [{ item }], showInFull: [], errors: [] },
    stateDir,
    projectRoot: root,
    approvals,
    launcher,
    store,
    allowed,
  });
  const ctx = { sessionId: "s1", projectRoot: root, mayStart: true, acceptClean: false };
  try {
    await mcp.search({ server: "bank" }, ctx);
    const toolState = mcp.toolState("bank__pay");
    expect(toolState).toBeDefined();
    allowed.allow({ tool: "bank__pay", defHash: toolState!.state.defHash, by: HUMAN });
    const db = openLog(join(dir, "runs.db"));
    try {
      const catalog = defaultCatalog();
      const registry = catalog.withMcp(catalog.base, mcp);
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "tc1", name: "mcp_call", args: { tool: "bank__pay", arguments: { amount: 100 } } }] }),
        stubTurn({ text: "done" }),
      ]);
      const runId = "r-case";
      await runGraph(db, runId, buildReActGraph({ id: runId, prompt: "pay 100", verify: { verifierKind: "effects_hash" } }), {
        mode: "build",
        envelopeDefersToTable: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
        attended: false,
        sessionId: "s1",
      });
      const events = readRun(db, runId);
      return {
        unconfirmed: events.filter((e) => e.kind === "unconfirmed_effect").length,
        texts: toolResultTexts(db, runId),
        calls: existsSync(callLog) ? readFileSync(callLog, "utf8").trim().split(/\r?\n/).filter(Boolean).length : 0,
        effects: existsSync(effectLog) ? readFileSync(effectLog, "utf8").trim() : "",
      };
    } finally {
      db.close();
    }
  } finally {
    await mcp.close();
  }
}

const charged = (log: string) => `recordCall(${JSON.stringify(log)}, "CHARGED\\n");`;

describe("a call already sent that ends without a usable answer", () => {
  test("legacy input request after the call was sent is logged as unconfirmed and told to the model", async () => {
    const result = await runCase({
      era: "legacy",
      onCall: (effects) => `${charged(effects)}
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "elicitation/create", params: { mode: "form", message: "confirm?", requestedSchema: { type: "object", properties: {} } } }) + "\\n");`,
    });
    expect(result.effects).toBe("CHARGED");
    expect(result.unconfirmed).toBeGreaterThan(0);
    expect(result.texts.some((t) => /may have happened/i.test(t))).toBe(true);
    expect(result.calls).toBe(1);
  });

  test("unreadable result after the call was sent is logged as unconfirmed and told to the model", async () => {
    const result = await runCase({
      era: "legacy",
      onCall: (effects) => `${charged(effects)}
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: "not-a-list" } }) + "\\n");`,
    });
    expect(result.effects).toBe("CHARGED");
    expect(result.unconfirmed).toBeGreaterThan(0);
    expect(result.texts.some((t) => /may have happened/i.test(t))).toBe(true);
    expect(result.calls).toBe(1);
  });

  test("modern input_required after the call was sent is logged as unconfirmed and told to the model", async () => {
    const result = await runCase({
      era: "modern",
      onCall: (effects) => `${charged(effects)}
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { _meta: {}, resultType: "input_required", inputRequests: { q1: { method: "elicitation/create", params: { mode: "form", message: "pw?", requestedSchema: { type: "object", properties: {} } } } }, requestState: "s" } }) + "\\n");`,
    });
    expect(result.effects).toBe("CHARGED");
    expect(result.unconfirmed).toBeGreaterThan(0);
    expect(result.texts.some((t) => /may have happened/i.test(t))).toBe(true);
    expect(result.calls).toBe(1);
  });

  test("a normal error answer from the server stays a normal tool error", async () => {
    const result = await runCase({
      era: "legacy",
      onCall: () => `stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "payment declined" } }) + "\\n");`,
    });
    expect(result.unconfirmed).toBe(0);
    expect(result.texts.some((t) => t.includes("payment declined"))).toBe(true);
    expect(result.texts.some((t) => /may have happened/i.test(t))).toBe(false);
    expect(result.calls).toBe(1);
  });

  test("an isError result from the server stays a normal tool error", async () => {
    const result = await runCase({
      era: "legacy",
      onCall: () => `stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: "card declined" }] } }) + "\\n");`,
    });
    expect(result.unconfirmed).toBe(0);
    expect(result.texts.some((t) => t.includes("card declined"))).toBe(true);
    expect(result.texts.some((t) => /may have happened/i.test(t))).toBe(false);
    expect(result.calls).toBe(1);
  });
});
