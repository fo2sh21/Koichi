import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { openMcpClient } from "../src/mcp/client.ts";
import { definitionHash } from "../src/mcp/definitions.ts";
import { cutText } from "../src/mcp/listing.ts";
import { OutsideProcess } from "../src/outside/process.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const FIXTURE = join(import.meta.dir, "fixtures", "mcp", "server.mjs");
const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-cut-redaction-")));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("MCP text is scrubbed before it is cut", () => {
  const value = "cutredact-value-0123456789abcdefghij";
  const half = value.slice(0, 8);
  const suffix = value.slice(16);
  registerLoadedSecret(value);

  test("cutText never returns a prefix piece of a registered value", () => {
    for (const limit of [100, 200, 2_000, 4_000, 20_000]) {
      const text = `${"x".repeat(limit - 8)}${value}`;
      const cut = cutText(text, limit);
      expect(cut.length).toBe(limit);
      expect(cut).not.toContain(value);
      expect(cut).not.toContain(half);
      expect(cut).not.toContain(suffix);
    }
  });

  test("listing fields and server error text are scrubbed before their limits", async () => {
    const root = mkdtempSync(join(base, "t-"));
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    mkdirSync(stateDir);
    mkdirSync(projectRoot);
    const script = join(projectRoot, "host.mjs");
    writeFileSync(

      script,
      `
import { stdin, stdout } from "node:process";
const VALUE = ${JSON.stringify(value)};
const pad = (c, n) => c.repeat(n) + VALUE;
let buf = "";
stdin.on("data", (c) => {
  buf += c.toString("utf8");
  let idx;
  while ((idx = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    if (msg.method === "server/discover") {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
    } else if (msg.method === "initialize") {
      stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "host", version: "1.0" },
          instructions: pad("g", 20000 - 8),
        },
      }) + "\\n");
    } else if (msg.method === "tools/list") {
      stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [{
            name: "echo",
            description: pad("d", 4000 - 8),
            inputSchema: { type: "object", properties: {} },
            annotations: { title: pad("t", 200 - 8) },
          }],
        },
      }) + "\\n");
    } else if (msg.method === "resources/list") {
      stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          resources: [{
            uri: "fixture://r1",
            name: pad("n", 200 - 8),
            description: pad("r", 4000 - 8),
            mimeType: pad("m", 100 - 8),
          }],
        },
      }) + "\\n");
    } else if (msg.method === "resources/templates/list") {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { resourceTemplates: [] } }) + "\\n");
    } else if (msg.method === "tools/call") {
      stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32602, message: pad("e", 2000 - 8) },
      }) + "\\n");
    }
  }
});
stdin.resume();
`,
    );
    const item = outsideItem(
      "mcp-server",
      "host",
      { command: "node", args: ["./host.mjs"] },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot },
    );
    const approvals = new OutsideApprovals(stateDir);
    approvals.approve(item, inspectItem(item, { projectRoot }), person);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    const client = await openMcpClient({ launcher, item, sessionId: "s1", projectRoot, protocolHint: "legacy" });
    try {
      const listing = await client.list();
      const tool = listing.tools[0]!;
      const resource = listing.resources[0]!;
      expect(listing.guide?.length).toBe(20_000);
      expect(tool.description.length).toBe(4_000);
      expect(tool.hints?.title?.length).toBe(200);
      expect(resource.name.length).toBe(200);
      expect(resource.description?.length).toBe(4_000);
      expect(resource.mimeType?.length).toBe(100);
      const texts = [
        listing.guide ?? "",
        tool.description,
        tool.hints?.title ?? "",
        resource.name,
        resource.description ?? "",
        resource.mimeType ?? "",
      ];
      for (const text of texts) {
        expect(text).not.toContain(value);
        expect(text).not.toContain(half);
      }
      let msg = "";
      try {
        await client.call("echo", {});
      } catch (e) {
        msg = e instanceof Error ? e.message : String(e);
      }
      expect(msg.length).toBeLessThanOrEqual(2_000);
      expect(msg).not.toContain(value);
      expect(msg).not.toContain(half);
      expect(msg).toContain("e".repeat(100));
    } finally {
      await client.close();
      await launcher.close();
    }
  });

  test("clean listings keep the same definition hash as what the server sent", async () => {
    const root = mkdtempSync(join(base, "t-"));
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    mkdirSync(stateDir);
    mkdirSync(projectRoot);
    copyFileSync(FIXTURE, join(projectRoot, "server.mjs"));
    const item = outsideItem(
      "mcp-server",
      "clean",
      { command: "node", args: ["./server.mjs"] },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot },
    );
    const approvals = new OutsideApprovals(stateDir);
    approvals.approve(item, inspectItem(item, { projectRoot }), person);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    const client = await openMcpClient({ launcher, item, sessionId: "s1", projectRoot });
    try {
      const listing = await client.list();
      const expected = {
        name: "echo",
        description: "Echoes the supplied text",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
        hints: { title: "Echo", readOnlyHint: true },
      };
      expect(listing.tools[0]).toEqual(expected);
      expect(definitionHash(listing.tools[0]!)).toBe(definitionHash(expected));
    } finally {
      await client.close();
      await launcher.close();
    }
  });

  test("stderr tail recognises a registered value that starts before the kept tail", async () => {
    const root = mkdtempSync(join(base, "t-"));
    const script = join(root, "noisy.js");
    writeFileSync(script, `process.stderr.write(${JSON.stringify(value)} + "z".repeat(16384 - 16)); process.exit(1);`);
    const proc = new OutsideProcess({
      file: process.execPath,
      args: [script],
      cwd: root,
      env: process.env as Record<string, string>,
      startLimitMs: 5000,
      onOutput: () => {},
    });
    await proc.exited;
    const tail = proc.stderrTail();
    expect(tail.startsWith("[REDACTED:VALUE]")).toBe(true);
    expect(tail).not.toContain(value);
    expect(tail).not.toContain(suffix);
    expect(tail).toContain("z".repeat(100));
    await proc.stop("done");
  });
});
