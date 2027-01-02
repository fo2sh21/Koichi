import http from "node:http";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
function opt(name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : "";
}

const portArg = opt("--port");
const portFile = opt("--port-file");
const readyFile = opt("--ready-file");
const logFile = opt("--log");
const effectFile = opt("--effect");
const markerFile = opt("--marker-file");
const gateFile = opt("--gate");
const modeFile = opt("--mode-file");
const pidFile = opt("--pid-file");

if (pidFile) appendFileSync(pidFile, `${process.pid}\n`);

const TOOL = {
  name: "act",
  description: "Write an effect with a call id.",
  inputSchema: {
    type: "object",
    properties: { callId: { type: "string" } },
    required: ["callId"],
  },
};

let era = "legacy";

function readMode() {
  try {
    return readFileSync(modeFile, "utf8").trim() || "normal";
  } catch {
    return "normal";
  }
}
function marker(line) {
  if (markerFile) appendFileSync(markerFile, `${line}\n`);
}
function effect(callId) {
  if (effectFile) appendFileSync(effectFile, `${callId}\n`);
}
async function waitGate() {
  if (!gateFile) return;
  while (!existsSync(gateFile)) await new Promise((r) => setTimeout(r, 10));
}
function sendJson(res, msg, headers = {}) {
  res.writeHead(200, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(msg));
}
function modernResult(result, cacheable = false) {
  return era === "modern"
    ? { _meta: {}, resultType: "complete", ...(cacheable ? { ttlMs: 0, cacheScope: "private" } : {}), ...result }
    : result;
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", async () => {
    if (req.method === "GET") {
      res.writeHead(405);
      res.end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    const body = Buffer.concat(chunks).toString("utf8");
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    if (logFile) appendFileSync(logFile, `${JSON.stringify(msg)}\n`);
    const { id, method, params } = msg;
    if (method === "server/discover") {
      era = "modern";
      sendJson(
        res,
        {
          jsonrpc: "2.0",
          id,
          result: {
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "http-fixture", version: "1.0.0" } },
            resultType: "complete",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
          },
        },
        { "mcp-session-id": "http-fixture-session" },
      );
      return;
    }
    if (method === "initialize") {
      era = "legacy";
      sendJson(res, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "http-fixture", version: "1.0.0" },
        },
      });
      return;
    }
    if (method === "ping") {
      sendJson(res, { jsonrpc: "2.0", id, result: modernResult({}) });
      return;
    }
    if (method === "tools/list") {
      sendJson(res, { jsonrpc: "2.0", id, result: modernResult({ tools: [TOOL] }, true) });
      return;
    }
    if (method === "tools/call") {
      const args = params?.arguments ?? {};
      const callId = typeof args.callId === "string" ? args.callId : "";
      effect(callId);
      const mode = readMode();
      if (mode === "cut-before-answer") {
        marker(`cut-before-answer ${process.pid} ${callId}`);
        await waitGate();
        res.socket?.destroy();
        return;
      }
      if (mode === "mid-stream") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const event = `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: { progressToken: "p", progress: 1, total: 2 },
        })}\n\n`;
        await new Promise((resolve) => res.write(event, resolve));
        marker(`mid-stream ${process.pid} ${callId}`);
        await waitGate();
        res.socket?.destroy();
        return;
      }
      sendJson(res, {
        jsonrpc: "2.0",
        id,
        result: modernResult({
          content: [{ type: "text", text: `ok ${callId}` }],
          isError: false,
        }),
      });
      return;
    }
    if (id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
});

const requestedPort = Number(portArg);
server.listen(Number.isInteger(requestedPort) && requestedPort > 0 ? requestedPort : 0, "127.0.0.1", () => {
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  if (portFile) writeFileSync(portFile, String(port));
  if (readyFile) writeFileSync(readyFile, String(process.pid));
});
