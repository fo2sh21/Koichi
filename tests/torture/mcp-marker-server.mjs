import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { stdin, stdout } from "node:process";

const argv = process.argv.slice(2);
function opt(name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : "";
}

const modeFile = opt("--mode-file");
const markerFile = opt("--marker-file");
const logFile = opt("--log");
const effectFile = opt("--effect");
const pidFile = opt("--pid-file");
const childPidFile = opt("--child-pid-file");

let mode = "normal";
try {
  mode = readFileSync(modeFile, "utf8").trim() || "normal";
} catch {}
if (pidFile) appendFileSync(pidFile, `${process.pid}\n`);

function marker(line) {
  if (markerFile) appendFileSync(markerFile, `${line}\n`);
}
function log(msg) {
  if (logFile) appendFileSync(logFile, `${JSON.stringify(msg)}\n`);
}
function effect(callId) {
  if (effectFile) appendFileSync(effectFile, `${callId}\n`);
}
function hang() {
  setInterval(() => {}, 1 << 30);
  return new Promise(() => {});
}
function writeLine(value, cb) {
  stdout.write(`${JSON.stringify(value)}\n`, cb);
}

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

if (mode === "start") {
  marker(`start ${process.pid}`);
  await hang();
}

function capabilities() {
  return { tools: {} };
}
function replyResult(id, result, cacheable = false) {
  const payload = era === "modern"
    ? { _meta: {}, resultType: "complete", ...(cacheable ? { ttlMs: 0, cacheScope: "private" } : {}), ...result }
    : result;
  writeLine({ jsonrpc: "2.0", id, result: payload });
}

async function handleToolCall(msg) {
  const params = msg.params ?? {};
  const args = params.arguments ?? {};
  const callId = typeof args.callId === "string" ? args.callId : "";
  effect(callId);
  if (mode === "after-request") {
    marker(`after-request ${process.pid} ${callId}`);
    await hang();
  }
  if (mode === "child") {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    if (child.pid && childPidFile) appendFileSync(childPidFile, `${child.pid}\n`);
    marker(`child ${process.pid} ${callId} ${child.pid ?? 0}`);
    await hang();
  }
  const resultPayload = era === "modern"
    ? {
        _meta: {},
        resultType: "complete",
        content: [{ type: "text", text: `ok ${callId}` }],
        isError: false,
      }
    : { content: [{ type: "text", text: `ok ${callId}` }], isError: false };
  const response = { jsonrpc: "2.0", id: msg.id, result: resultPayload };
  if (mode === "write-partial") {
    const full = `${JSON.stringify(response)}\n`;
    await new Promise((resolve) => stdout.write(full.slice(0, Math.max(1, Math.floor(full.length / 2))), resolve));
    marker(`write-partial ${process.pid} ${callId}`);
    await hang();
  }
  if (mode === "after-answer") {
    await new Promise((resolve) => stdout.write(`${JSON.stringify(response)}\n`, resolve));
    marker(`after-answer ${process.pid} ${callId}`);
    await hang();
  }
  if (mode === "hold") {
    marker(`hold ${process.pid} ${callId}`);
    await hang();
  }
  writeLine(response);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") return;
  if (msg.id === undefined) return;
  const { id, method } = msg;

  if (method === "server/discover") {
    era = "modern";
    replyResult(id, {
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "marker-server", version: "1.0.0" } },
      supportedVersions: ["2026-07-28"],
      capabilities: capabilities(),
    });
    return;
  }
  if (method === "initialize") {
    era = "legacy";
    replyResult(id, {
      protocolVersion: "2025-11-25",
      capabilities: capabilities(),
      serverInfo: { name: "marker-server", version: "1.0.0" },
    });
    return;
  }
  if (method === "ping") {
    replyResult(id, {});
    return;
  }
  if (method === "tools/list") {
    if (mode === "list") {
      marker(`list ${process.pid}`);
      await hang();
    }
    replyResult(id, { tools: [TOOL] }, true);
    return;
  }
  if (method === "tools/call") {
    await handleToolCall(msg);
    return;
  }
  writeLine({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } });
}

let pending = Buffer.alloc(0);
stdin.on("data", (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  for (;;) {
    const nl = pending.indexOf(0x0a);
    if (nl === -1) break;
    let lineBuf = pending.subarray(0, nl);
    pending = pending.subarray(nl + 1);
    if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
    const line = lineBuf.toString("utf8").trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    log(parsed);
    void handleMessage(parsed);
  }
});
stdin.resume();
