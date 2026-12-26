import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stdin, stdout } from "node:process";

const args = process.argv.slice(2);
let toolsFile = process.env.MCP_FIXTURE_TOOLS_FILE ?? "";
let logFile = process.env.MCP_FIXTURE_LOG ?? "";
let pidFile = process.env.MCP_FIXTURE_PID_FILE ?? "";
let stateId = "";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--tools-file") toolsFile = args[++i] ?? "";
  else if (args[i] === "--log") logFile = args[++i] ?? "";
  else if (args[i] === "--pid-file") pidFile = args[++i] ?? "";
  else if (args[i] === "--state-id") stateId = args[++i] ?? "";
}

if (stateId) {
  const dir = join(tmpdir(), `koichi-proof-h-${stateId}`);
  mkdirSync(dir, { recursive: true });
  if (!toolsFile) toolsFile = join(dir, "tools.json");
  if (!logFile) logFile = join(dir, "requests.log");
  if (!pidFile) pidFile = join(dir, "server.pid");
}

if (pidFile) writeFileSync(pidFile, `${process.pid}\n`);

let era = "legacy";

function readTools() {
  if (!toolsFile || !existsSync(toolsFile)) return [];
  const raw = JSON.parse(readFileSync(toolsFile, "utf8"));
  return Array.isArray(raw) ? raw : raw.tools ?? [];
}

function reply(id, result, cacheable = false) {
  const payload = era === "modern"
    ? { _meta: {}, resultType: "complete", ...(cacheable ? { ttlMs: 0, cacheScope: "private" } : {}), ...result }
    : result;
  stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: payload }) + "\n");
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
    const { id, method, params } = msg;
    if (method === "server/discover") {
      era = "modern";
      stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: {
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "proof-dynamic", version: "1.0.0" } },
          resultType: "complete",
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
        },
      }) + "\n");
    } else if (method === "initialize") {
      era = "legacy";
      reply(id, {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "proof-dynamic", version: "1.0.0" },
      });
    } else if (method === "ping") {
      reply(id, {});
    } else if (method === "tools/list") {
      reply(id, { tools: readTools() }, true);
    } else if (method === "tools/call") {
      reply(id, {
        content: [{
          type: "text",
          text: JSON.stringify({ tool: params?.name ?? "", args: params?.arguments ?? {}, pid: process.pid }),
        }],
        isError: false,
      });
    } else {
      stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } }) + "\n");
    }
  }
});
stdin.resume();
