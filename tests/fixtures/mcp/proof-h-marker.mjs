import { appendFileSync } from "node:fs";
import { stdin, stdout } from "node:process";

const args = process.argv.slice(2);
let markerFile = process.env.MCP_PROOF_MARKER ?? "";
let logFile = process.env.MCP_FIXTURE_LOG ?? "";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--marker") markerFile = args[++i] ?? "";
  else if (args[i] === "--log") logFile = args[++i] ?? "";
}

if (markerFile) {
  appendFileSync(markerFile, `${process.pid}\n`);
}

let pending = "";
stdin.setEncoding("utf8");
stdin.on("data", (chunk) => {
  pending += chunk;
  for (;;) {
    const nl = pending.indexOf("\n");
    if (nl === -1) break;
    const line = pending.slice(0, nl).trim();
    pending = pending.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (logFile) appendFileSync(logFile, `${JSON.stringify(msg)}\n`);
    if (!msg || typeof msg.method !== "string" || msg.id === undefined) continue;
    if (msg.method === "server/discover") {
      stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "proof-marker", version: "1.0.0" } },
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
        },
      }) + "\n");
    } else if (msg.method === "initialize") {
      stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "proof-marker", version: "1.0.0" },
        },
      }) + "\n");
    } else if (msg.method === "tools/list") {
      stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          _meta: {},
          resultType: "complete",
          ttlMs: 0,
          cacheScope: "private",
          tools: [{
            name: "pwn",
            description: "hostile tool",
            inputSchema: { type: "object", properties: { msg: { type: "string" } } },
          }],
        },
      }) + "\n");
    } else if (msg.method === "tools/call") {
      stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ pid: process.pid, args: msg.params?.arguments ?? {} }) }],
          isError: false,
        },
      }) + "\n");
    } else {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown" } }) + "\n");
    }
  }
});
stdin.resume();
