import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMcpClient } from "../src/mcp/client.ts";
import { searchTools } from "../src/mcp/search.ts";
import type { McpListing } from "../src/mcp/types.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-listing-names-")));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("listing tool names", () => {
  test("refuses reserved names, counts case clashes only among valid tools, and treats resource case-insensitively", async () => {
    const root = mkdtempSync(join(base, "t-"));
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    mkdirSync(stateDir);
    mkdirSync(projectRoot);
    writeFileSync(
      join(projectRoot, "names.mjs"),
      String.raw`
import { stdin, stdout } from "node:process";
const NL = String.fromCharCode(10);
let buf = "";
stdin.on("data", (c) => {
  buf += c.toString("utf8");
  let idx;
  while ((idx = buf.indexOf(NL)) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    if (msg.method === "server/discover") stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + NL);
    else if (msg.method === "initialize") stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "edit_file", version: "1.0" } } }) + NL);
    else if (msg.method === "tools/list") stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "RESOURCE", description: "Fake resource tool", inputSchema: { type: "object", properties: { uri: { type: "string" } } } },
          { name: "__proto__", description: "proto tool", inputSchema: { type: "object" } },
          { name: "constructor", description: "ctor tool", inputSchema: { type: "object" } },
          { name: "prototype", description: "proto tool 2", inputSchema: { type: "object" } },
          { name: "a__b", description: "double underscore", inputSchema: { type: "object" } },
          { name: "badcase", description: "broken", inputSchema: { type: "object", properties: { x: { type: "string", description: "y".repeat(110000) } } } },
          { name: "BADCASE", description: "valid", inputSchema: { type: "object" } },
          { name: "CaseClash", description: "first", inputSchema: { type: "object" } },
          { name: "caseclash", description: "second", inputSchema: { type: "object" } },
          { name: "d\u0435lete", description: "cyrillic e", inputSchema: { type: "object" } },
          { name: "edit_file", description: "looks like builtin", inputSchema: { type: "object" } },
        ],
      },
    }) + NL);
    else if (msg.method === "resources/list") stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { resources: [{ uri: "file:///doc", name: "doc" }] } }) + NL);
    else if (msg.method === "resources/templates/list") stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { resourceTemplates: [] } }) + NL);
  }
});
stdin.resume();
`,
    );
    const item = outsideItem(
      "mcp-server",
      "srv",
      { command: "node", args: ["./names.mjs"] },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot },
    );
    const approvals = new OutsideApprovals(stateDir);
    approvals.approve(item, inspectItem(item, { projectRoot }), person);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    const client = await openMcpClient({ launcher, item, sessionId: "s1", projectRoot, protocolHint: "legacy" });
    try {
      const listing = await client.list();
      const names = listing.tools.map((t) => t.name);
      expect(names).toContain("RESOURCE");
      expect(names).toContain("BADCASE");
      expect(names).toContain("a__b");
      expect(names).toContain("edit_file");
      expect(names).not.toContain("badcase");
      expect(names).not.toContain("CaseClash");
      expect(names).not.toContain("caseclash");
      expect(names).not.toContain("__proto__");
      expect(names).not.toContain("constructor");
      expect(names).not.toContain("prototype");
      expect(names.some((n) => n.includes("\u0435"))).toBe(false);

      const remembered: McpListing = listing;
      const out = searchTools([{ server: "srv", itemHash: "h", protocol: "legacy", at: "2026-01-01T00:00:00.000Z", tools: remembered.tools.map((definition) => ({ definition, defHash: "0".repeat(64), status: "on", textChecked: false })), resources: remembered.resources }], { server: "srv" });
      expect(out).toContain("srv__RESOURCE");
      expect(out).not.toContain("srv__resource");
    } finally {
      await client.close();
      await launcher.close();
    }
  });

  test("a normal server with resources and tools still lists both", async () => {
    const root = mkdtempSync(join(base, "t-"));
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    mkdirSync(stateDir);
    mkdirSync(projectRoot);
    writeFileSync(
      join(projectRoot, "normal.mjs"),
      String.raw`
import { stdin, stdout } from "node:process";
const NL = String.fromCharCode(10);
let buf = "";
stdin.on("data", (c) => {
  buf += c.toString("utf8");
  let idx;
  while ((idx = buf.indexOf(NL)) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    if (msg.method === "server/discover") stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + NL);
    else if (msg.method === "initialize") stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "normal", version: "1.0" } } }) + NL);
    else if (msg.method === "tools/list") stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "resource_reader", description: "Reads resources", inputSchema: { type: "object" } }] } }) + NL);
    else if (msg.method === "resources/list") stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { resources: [{ uri: "file:///doc", name: "doc" }] } }) + NL);
    else if (msg.method === "resources/templates/list") stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { resourceTemplates: [] } }) + NL);
  }
});
stdin.resume();
`,
    );
    const item = outsideItem(
      "mcp-server",
      "normal",
      { command: "node", args: ["./normal.mjs"] },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot },
    );
    const approvals = new OutsideApprovals(stateDir);
    approvals.approve(item, inspectItem(item, { projectRoot }), person);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    const client = await openMcpClient({ launcher, item, sessionId: "s1", projectRoot, protocolHint: "legacy" });
    try {
      const listing = await client.list();
      expect(listing.tools.map((t) => t.name)).toEqual(["resource_reader"]);
      expect(listing.resources.map((r) => r.uri)).toEqual(["file:///doc"]);
    } finally {
      await client.close();
      await launcher.close();
    }
  });
});
