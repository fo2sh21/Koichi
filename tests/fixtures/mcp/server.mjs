import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { stdin, stdout, stderr } from "node:process";

function parseArgs(argv) {
  const opts = {
    mode: process.env.MCP_FIXTURE_MODE ?? "both",
    callBehavior: process.env.MCP_FIXTURE_CALL_BEHAVIOR ?? "echo",
    legacyVersion: "2025-11-25",
    modernVersion: "2026-07-28",
    toolsFile: process.env.MCP_FIXTURE_TOOLS_FILE ?? "",
    logFile: process.env.MCP_FIXTURE_LOG ?? "",
    childPidFile: process.env.MCP_FIXTURE_CHILD_PID_FILE ?? "",
    pidFile: process.env.MCP_FIXTURE_PID_FILE ?? "",
    instructions: process.env.MCP_FIXTURE_INSTRUCTIONS ?? "",
    errorMessage: "fixture error",
    pageSize: 0,
    repeatCursor: false,
    cursorCycle: false,
    infinitePages: false,
    noTools: false,
    noResources: false,
    garbageBeforeReply: 0,
    garbageOnStart: 0,
    useCrlf: false,
    splitUtf8: false,
    spawnChild: false,
    hangAfterStart: false,
    floodOnStart: false,
    floodLineBytes: 11 * 1024 * 1024,
    discoverDelayMs: 0,
    replyDelayMs: 0,
    progressCount: 0,
    progressIntervalMs: 30,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i] ?? "";
    switch (arg) {
      case "--mode": opts.mode = next(); break;
      case "--call-behavior": opts.callBehavior = next(); break;
      case "--legacy-version": opts.legacyVersion = next(); break;
      case "--modern-version": opts.modernVersion = next(); break;
      case "--tools-file": opts.toolsFile = next(); break;
      case "--log": opts.logFile = next(); break;
      case "--child-pid-file": opts.childPidFile = next(); break;
      case "--pid-file": opts.pidFile = next(); break;
      case "--instructions": opts.instructions = next(); break;
      case "--error-message": opts.errorMessage = next(); break;
      case "--page-size": opts.pageSize = Number(next()) || 0; break;
      case "--repeat-cursor": opts.repeatCursor = true; break;
      case "--cursor-cycle": opts.cursorCycle = true; break;
      case "--infinite-pages": opts.infinitePages = true; break;
      case "--no-tools": opts.noTools = true; break;
      case "--no-resources": opts.noResources = true; break;
      case "--garbage-before-reply": opts.garbageBeforeReply = Number(next()) || 0; break;
      case "--garbage-on-start": opts.garbageOnStart = Number(next()) || 0; break;
      case "--use-crlf": opts.useCrlf = true; break;
      case "--split-utf8": opts.splitUtf8 = true; break;
      case "--spawn-child": opts.spawnChild = true; break;
      case "--hang-after-start": opts.hangAfterStart = true; break;
      case "--flood-on-start": opts.floodOnStart = true; break;
      case "--flood-line-bytes": opts.floodLineBytes = Number(next()) || opts.floodLineBytes; break;
      case "--discover-delay-ms": opts.discoverDelayMs = Number(next()) || 0; break;
      case "--reply-delay-ms": opts.replyDelayMs = Number(next()) || 0; break;
      case "--progress-count": opts.progressCount = Number(next()) || 0; break;
      case "--progress-interval-ms": opts.progressIntervalMs = Number(next()) || 30; break;
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const eol = opts.useCrlf ? "\r\n" : "\n";

const DEFAULT_TOOLS = [
  {
    name: "echo",
    description: "Echoes the supplied text",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
    annotations: { title: "Echo", readOnlyHint: true },
  },
];

const DEFAULT_RESOURCES = [
  {
    uri: "fixture://readme",
    name: "readme",
    description: "Fixture readme",
    mimeType: "text/plain",
  },
];

const DEFAULT_TEMPLATES = [
  {
    uriTemplate: "fixture://item/{id}",
    name: "item",
    description: "Fixture item template",
    mimeType: "text/plain",
  },
];

function loadConfig() {
  if (!opts.toolsFile) {
    return {
      tools: opts.noTools ? [] : DEFAULT_TOOLS,
      resources: opts.noResources ? [] : DEFAULT_RESOURCES,
      resourceTemplates: opts.noResources ? [] : DEFAULT_TEMPLATES,
      instructions: opts.instructions || undefined,
      pageSize: opts.pageSize,
    };
  }
  const raw = JSON.parse(readFileSync(opts.toolsFile, "utf8"));
  if (Array.isArray(raw)) {
    return {
      tools: raw,
      resources: opts.noResources ? [] : DEFAULT_RESOURCES,
      resourceTemplates: opts.noResources ? [] : DEFAULT_TEMPLATES,
      instructions: opts.instructions || undefined,
      pageSize: opts.pageSize,
    };
  }
  return {
    tools: raw.tools ?? (opts.noTools ? [] : DEFAULT_TOOLS),
    resources: raw.resources ?? (opts.noResources ? [] : DEFAULT_RESOURCES),
    resourceTemplates: raw.resourceTemplates ?? (opts.noResources ? [] : DEFAULT_TEMPLATES),
    instructions: raw.instructions ?? (opts.instructions || undefined),
    pageSize: raw.pageSize ?? opts.pageSize,
  };
}

const config = loadConfig();
let era = "legacy";
let nextServerReqId = 1;
const spawnedChildren = [];

function spawnHelperChild() {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  if (child.pid) {
    spawnedChildren.push(child.pid);
    if (opts.childPidFile) appendFileSync(opts.childPidFile, `${child.pid}\n`);
    stderr.write(`CHILD_PID=${child.pid}\n`);
  }
  return child.pid;
}

if (opts.pidFile) {
  writeFileSync(opts.pidFile, `${process.pid}\n`);
}
if (opts.spawnChild) {
  spawnHelperChild();
}

function logMessage(msg) {
  if (!opts.logFile) return;
  appendFileSync(opts.logFile, `${JSON.stringify(msg)}\n`);
}

function writeRawLine(line) {
  if (opts.splitUtf8) {
    const buf = Buffer.from(line + eol, "utf8");
    for (let i = 0; i < buf.length; i++) {
      stdout.write(buf.subarray(i, i + 1));
    }
    return;
  }
  stdout.write(line + eol);
}

function send(msg) {
  for (let i = 0; i < opts.garbageBeforeReply; i++) {
    writeRawLine(`garbage line ${i + 1}`);
  }
  writeRawLine(JSON.stringify(msg));
}

function replyResult(id, result, cacheable = false) {
  const payload = era === "modern"
    ? {
        _meta: {},
        resultType: "complete",
        ...(cacheable ? { ttlMs: 0, cacheScope: "private" } : {}),
        ...result,
      }
    : result;
  send({ jsonrpc: "2.0", id, result: payload });
}

function replyError(id, code, message, data) {
  send({
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });
}

function capabilities() {
  const caps = {};
  if (!opts.noTools) caps.tools = {};
  if (!opts.noResources) caps.resources = {};
  return caps;
}

function paginate(items, cursor) {
  const pageSize = config.pageSize;
  if (opts.infinitePages) {
    const idx = cursor ? Number(cursor.slice(1)) || 0 : 0;
    const item = items[0] ?? { name: `tool_${idx}`, uri: `fixture://r/${idx}`, description: "paged", inputSchema: { type: "object" } };
    const numbered = item.uri
      ? { ...item, uri: `fixture://r/${idx}`, name: `r_${idx}` }
      : { ...item, name: `tool_${idx}` };
    return { items: [numbered], nextCursor: `p${idx + 1}` };
  }
  if (opts.repeatCursor) {
    return { items, nextCursor: "loop" };
  }
  if (opts.cursorCycle) {
    return { items, nextCursor: cursor === "a" ? "b" : "a" };
  }
  if (!pageSize || pageSize <= 0) {
    return { items };
  }
  const offset = cursor ? Number(cursor) || 0 : 0;
  const slice = items.slice(offset, offset + pageSize);
  const nextOffset = offset + pageSize;
  return nextOffset < items.length
    ? { items: slice, nextCursor: String(nextOffset) }
    : { items: slice };
}

async function emitProgress(token, count, intervalMs) {
  if (token === undefined) return;
  for (let i = 1; i <= count; i++) {
    await new Promise((r) => setTimeout(r, intervalMs));
    send({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken: token, progress: i, total: count },
    });
  }
}

async function handleToolCall(msg) {
  const params = msg.params ?? {};
  const name = params.name ?? "";
  const args = params.arguments ?? {};
  const progressToken = params._meta?.progressToken;
  const behavior = typeof args.behavior === "string" ? args.behavior : opts.callBehavior;

  if (behavior === "die") {
    process.exit(1);
  }
  if (behavior === "never-answer") {
    return;
  }
  if (behavior === "spawn-and-hang") {
    spawnHelperChild();
    return;
  }
  if (behavior === "hang-after-progress") {
    await emitProgress(progressToken, opts.progressCount || 2, opts.progressIntervalMs);
    return;
  }
  if (behavior === "flood-line") {
    stdout.write("x".repeat(opts.floodLineBytes) + eol);
    return;
  }
  if (behavior === "garbage-many") {
    for (let i = 0; i < 25; i++) writeRawLine(`not-json-${i}`);
    return;
  }
  if (behavior === "header-mismatch") {
    replyError(msg.id, -32020, "Header mismatch");
    return;
  }
  if (behavior === "rpc-error") {
    const text = typeof args.message === "string" ? args.message : opts.errorMessage;
    replyError(msg.id, -32602, text);
    return;
  }
  if (behavior === "input-required") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        _meta: {},
        resultType: "input_required",
        inputRequests: {
          q1: {
            method: "elicitation/create",
            params: { mode: "form", message: "Need input", requestedSchema: { type: "object", properties: {} } },
          },
        },
        requestState: "state-1",
      },
    });
    return;
  }
  if (behavior === "ask-elicitation" || behavior === "ask-sampling" || behavior === "ask-roots") {
    if (era === "modern") {
      const method = behavior === "ask-elicitation"
        ? "elicitation/create"
        : behavior === "ask-sampling"
          ? "sampling/createMessage"
          : "roots/list";
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          _meta: {},
          resultType: "input_required",
          inputRequests: {
            req1: { method, params: {} },
          },
          requestState: "state-1",
        },
      });
      return;
    }
    const reqId = nextServerReqId++;
    const req = behavior === "ask-elicitation"
      ? { method: "elicitation/create", params: { mode: "form", message: "Need input", requestedSchema: { type: "object", properties: {} } } }
      : behavior === "ask-sampling"
        ? { method: "sampling/createMessage", params: { messages: [], maxTokens: 10 } }
        : { method: "roots/list", params: {} };
    send({ jsonrpc: "2.0", id: reqId, ...req });
    return;
  }
  if (behavior === "rich") {
    replyResult(msg.id, {
      content: [
        { type: "text", text: "first part" },
        { type: "image", data: Buffer.from("fake-png-bytes").toString("base64"), mimeType: "image/png" },
        { type: "audio", data: Buffer.from("fake-wav").toString("base64"), mimeType: "audio/wav" },
        { type: "resource_link", uri: "fixture://doc", name: "doc", mimeType: "text/markdown" },
        { type: "resource", resource: { uri: "fixture://embed", mimeType: "text/plain", text: "embedded" } },
        { type: "text", text: "second part" },
      ],
      structuredContent: { ignored: true },
      isError: false,
    });
    return;
  }
  if (behavior === "structured") {
    replyResult(msg.id, {
      content: [],
      structuredContent: { ok: true, count: 3 },
      isError: Boolean(args.isError),
    });
    return;
  }
  if (behavior === "is-error") {
    replyResult(msg.id, {
      content: [{ type: "text", text: String(args.text ?? "tool failed") }],
      isError: true,
    });
    return;
  }

  const delay = typeof args.delayMs === "number" ? args.delayMs : opts.replyDelayMs;
  const progressCount = typeof args.progressCount === "number" ? args.progressCount : opts.progressCount;
  const progressIntervalMs = typeof args.progressIntervalMs === "number" ? args.progressIntervalMs : opts.progressIntervalMs;
  if (progressCount > 0) {
    await emitProgress(progressToken, progressCount, progressIntervalMs);
  }
  if (delay > 0) {
    await new Promise((r) => setTimeout(r, delay));
  }
  replyResult(msg.id, {
    content: [{ type: "text", text: JSON.stringify({ tool: name, args, era, pid: process.pid, children: spawnedChildren }) }],
    isError: false,
  });
}

async function handleMessage(msg) {
  logMessage(msg);
  if (opts.hangAfterStart || opts.mode === "never-answer") return;
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") return;
  if (msg.id === undefined) return;

  const { id, method, params } = msg;

  if (method === "server/discover") {
    if (opts.mode === "ignore-discover") return;
    if (opts.mode === "exit-on-discover") process.exit(1);
    if (opts.mode === "legacy-only") {
      replyError(id, -32601, "Method not found");
      return;
    }
    if (opts.discoverDelayMs > 0) {
      await new Promise((r) => setTimeout(r, opts.discoverDelayMs));
    }
    era = "modern";
    send({
      jsonrpc: "2.0",
      id,
      result: {
        _meta: {
          "io.modelcontextprotocol/serverInfo": { name: "fixture-server", version: "1.0.0" },
        },
        resultType: "complete",
        supportedVersions: [opts.modernVersion],
        capabilities: capabilities(),
        ...(config.instructions ? { instructions: config.instructions } : {}),
      },
    });
    return;
  }

  if (method === "initialize") {
    era = "legacy";
    replyResult(id, {
      protocolVersion: opts.legacyVersion,
      capabilities: capabilities(),
      serverInfo: { name: "fixture-server", version: "1.0.0" },
      ...(config.instructions ? { instructions: config.instructions } : {}),
    });
    return;
  }

  if (method === "ping") {
    replyResult(id, {});
    return;
  }

  if (method === "tools/list") {
    if (opts.noTools) {
      replyError(id, -32601, "Method not found");
      return;
    }
    const page = paginate(config.tools, params?.cursor);
    replyResult(
      id,
      {
        tools: page.items,
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      },
      true,
    );
    return;
  }

  if (method === "resources/list") {
    if (opts.noResources) {
      replyError(id, -32601, "Method not found");
      return;
    }
    const page = paginate(config.resources, params?.cursor);
    replyResult(
      id,
      {
        resources: page.items,
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      },
      true,
    );
    return;
  }

  if (method === "resources/templates/list") {
    if (opts.noResources) {
      replyError(id, -32601, "Method not found");
      return;
    }
    const page = paginate(config.resourceTemplates, params?.cursor);
    replyResult(
      id,
      {
        resourceTemplates: page.items,
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      },
      true,
    );
    return;
  }

  if (method === "tools/call") {
    await handleToolCall(msg);
    return;
  }

  if (method === "resources/read") {
    if (opts.callBehavior === "die") process.exit(1);
    if (opts.callBehavior === "never-answer") return;
    if (opts.callBehavior === "rpc-error") {
      replyError(id, -32602, opts.errorMessage);
      return;
    }
    const uri = params?.uri ?? "";
    replyResult(
      id,
      {
        contents: [{ uri, mimeType: "text/plain", text: `content of ${uri}` }],
      },
      true,
    );
    return;
  }

  replyError(id, -32601, `Unknown method: ${method}`);
}

for (let i = 0; i < opts.garbageOnStart; i++) {
  writeRawLine(`startup garbage ${i + 1}`);
}
if (opts.floodOnStart) {
  stdout.write("x".repeat(opts.floodLineBytes) + eol);
}

let pending = Buffer.alloc(0);
stdin.on("data", (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  for (;;) {
    const nl = pending.indexOf(0x0a);
    if (nl === -1) break;
    let lineBuf = pending.subarray(0, nl);
    pending = pending.subarray(nl + 1);
    if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
      lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
    }
    const line = lineBuf.toString("utf8").trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    void handleMessage(parsed);
  }
});
stdin.resume();
