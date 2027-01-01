import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = process.argv.slice(2);
function flagValue(name) {
  const prefix = `--${name}=`;
  const hit = args.find((a) => a.startsWith(prefix));
  return hit === undefined ? undefined : hit.slice(prefix.length);
}
function hasFlag(name) {
  return args.includes(`--${name}`);
}

const mode = flagValue("mode") ?? "pull";
const logPath = flagValue("log");
const envOutPath = flagValue("env-out");
const cwdOutPath = flagValue("cwd-out");
const pidOutPath = flagValue("pid-out");
const countFile = flagValue("count-file");
const delayAfterInitMs = Number(flagValue("delay-after-init-ms") ?? "0");
const siblingDelayMs = Number(flagValue("sibling-delay-ms") ?? "0");
const slowShutdownMs = Number(flagValue("slow-shutdown-ms") ?? "0");
const slowOn = flagValue("slow-on");
const slowMs = Number(flagValue("slow-ms") ?? "0");
const crashOn = flagValue("crash-on");
const floodCount = Number(flagValue("flood") ?? "0");
const applyEditFile = flagValue("apply-edit");
const extraDiagUri = flagValue("extra-diag");
const uriStyle = flagValue("uri-style") ?? "default";
const hang = hasFlag("hang");
const hangAfterInit = hasFlag("hang-after-init");
const crash = hasFlag("crash");
const crashAfterInit = hasFlag("crash-after-init");
const garbage = hasFlag("garbage");
const hugeFrame = hasFlag("huge-frame");
const askConfig = hasFlag("ask-config");
const askUnknown = hasFlag("ask-unknown");
const stalePush = hasFlag("stale-push");
const noAnswerOn = flagValue("no-answer-on");

if (countFile) {
  let prev = 0;
  if (existsSync(countFile)) {
    const parsed = Number(readFileSync(countFile, "utf8").trim());
    if (Number.isFinite(parsed)) prev = parsed;
  }
  writeFileSync(countFile, String(prev + 1), "utf8");
}

if (envOutPath) writeFileSync(envOutPath, JSON.stringify(process.env), "utf8");
if (cwdOutPath) writeFileSync(cwdOutPath, process.cwd(), "utf8");
if (pidOutPath) writeFileSync(pidOutPath, String(process.pid), "utf8");

if (crash) process.exit(1);

function log(entry) {
  if (!logPath) return;
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf8");
}

function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function styleUri(uri) {
  if (uriStyle === "default") return uri;
  let fsPath;
  try {
    fsPath = fileURLToPath(uri);
  } catch {
    return uri;
  }
  let href = pathToFileURL(fsPath).href;
  if (uriStyle === "upper-drive") {
    href = href.replace(/^file:\/\/\/([a-z]):/, (_, d) => `file:///${d.toUpperCase()}:`);
  } else if (uriStyle === "lower-drive") {
    href = href.replace(/^file:\/\/\/([A-Z]):/, (_, d) => `file:///${d.toLowerCase()}:`);
  } else if (uriStyle === "encoded") {
    href = href.replace(/^file:\/\/\/([A-Za-z]):/, (_, d) => `file:///${d.toLowerCase()}%3A`);
  }
  return href;
}

const docs = new Map();
let rootPath = "";
let serverReqId = 10_000;
let specialSent = false;

function computeDiagnostics(uri, text) {
  if (floodCount > 0) {
    return Array.from({ length: floodCount }, (_, i) => ({
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      severity: 1,
      code: "FLOOD",
      source: "fake",
      message: `flood ${i}`,
    }));
  }
  const diags = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = /\bBAD:([^\r\n]+)/.exec(line);
    if (match) {
      diags.push({
        range: { start: { line: i, character: Math.max(0, match.index) }, end: { line: i, character: line.length } },
        severity: line.includes("WARN:") ? 2 : 1,
        code: "FAKE001",
        source: "fake",
        message: match[1].trim(),
      });
    }
  }
  if (uri && extraDiagUri && diags.length >= 0) {
    // Emitted separately via push or alongside in push mode.
  }
  return diags;
}

function crossDiagnosticsFor(targetUri) {
  const targetName = basename(fileURLToPath(targetUri));
  const extra = [];
  for (const [, doc] of docs) {
    const lines = doc.text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const match = /XBAD:([^:\s]+):([^\r\n]+)/.exec(lines[i]);
      if (match && match[1] === targetName) {
        extra.push({
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          severity: 1,
          code: "XFAKE",
          source: "fake",
          message: match[2].trim(),
        });
      }
    }
  }
  return extra;
}

function allDiagnosticsFor(uri) {
  const doc = docs.get(uri);
  if (!doc) return [];
  return [...computeDiagnostics(uri, doc.text), ...crossDiagnosticsFor(uri)];
}

function maybeSendServerRequests() {
  if (specialSent) return;
  specialSent = true;
  if (applyEditFile) {
    send({
      id: ++serverReqId,
      method: "workspace/applyEdit",
      params: {
        label: "fake edit",
        edit: {
          changes: {
            [pathToFileURL(applyEditFile).href]: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                newText: "MODIFIED_BY_APPLY_EDIT\n",
              },
            ],
          },
        },
      },
    });
  }
  if (askConfig) {
    send({
      id: ++serverReqId,
      method: "workspace/configuration",
      params: { items: [{ section: "fake.a" }, { section: "fake.b" }] },
    });
  }
  if (askUnknown) {
    send({
      id: ++serverReqId,
      method: "fake/unsupportedRequest",
      params: {},
    });
  }
}

function maybeTriggerFault() {
  if (crashAfterInit) process.exit(1);
  if (garbage) {
    process.stdout.write("THIS IS NOT LSP\r\n\r\n");
    return true;
  }
  if (hugeFrame) {
    process.stdout.write("Content-Length: 5000000\r\n\r\n");
    return true;
  }
  return false;
}

function pushFor(uri, version, extraDelayMs = 0) {
  if (mode !== "push" && mode !== "push-noversion") return;
  const doc = docs.get(uri);
  if (!doc) return;
  if (noAnswerOn && doc.text.includes(noAnswerOn)) return;
  const emit = () => {
    const outUri = styleUri(uri);
    const params = {
      uri: outUri,
      diagnostics: allDiagnosticsFor(uri),
    };
    if (mode === "push") params.version = version;
    send({ method: "textDocument/publishDiagnostics", params });
    if (stalePush && mode === "push" && version > 1) {
      send({
        method: "textDocument/publishDiagnostics",
        params: {
          uri: outUri,
          version: version - 1,
          diagnostics: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              severity: 1,
              code: "STALE",
              source: "fake",
              message: "stale error",
            },
          ],
        },
      });
    }
    if (extraDiagUri) {
      send({
        method: "textDocument/publishDiagnostics",
        params: {
          uri: extraDiagUri,
          diagnostics: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              severity: 1,
              code: "SECRET",
              source: "fake",
              message: "should never be shown",
            },
          ],
        },
      });
    }
  };
  const wait = (slowOn && doc.text.includes(slowOn) ? slowMs : delayAfterInitMs) + extraDelayMs;
  if (wait > 0) setTimeout(emit, wait);
  else emit();
}

function findDocByUri(uri) {
  if (docs.has(uri)) return uri;
  const norm = decodeURIComponent(uri).toLowerCase();
  for (const key of docs.keys()) {
    if (decodeURIComponent(key).toLowerCase() === norm) return key;
  }
  return uri;
}

function handleMessage(msg) {
  if (msg.method) {
    log({ kind: msg.id !== undefined ? "request" : "notification", method: msg.method, id: msg.id });
  } else if (msg.id !== undefined) {
    log({ kind: "reply", id: msg.id, result: msg.result, error: msg.error });
    return;
  }
  if (crashOn && msg.method === crashOn) process.exit(1);
  if (hang) return;

  switch (msg.method) {
    case "initialize": {
      if (msg.params?.rootUri) {
        try {
          rootPath = fileURLToPath(msg.params.rootUri);
        } catch {
          rootPath = "";
        }
      }
      const capabilities = {
        textDocumentSync: 1,
      };
      if (mode === "pull") capabilities.diagnosticProvider = { interFileDependencies: true, workspaceDiagnostics: false };
      send({ id: msg.id, result: { capabilities } });
      return;
    }
    case "initialized": {
      maybeSendServerRequests();
      return;
    }
    case "textDocument/didOpen": {
      if (maybeTriggerFault()) return;
      const td = msg.params.textDocument;
      docs.set(td.uri, { version: td.version, text: td.text });
      if (!hangAfterInit) pushFor(td.uri, td.version);
      return;
    }
    case "textDocument/didChange": {
      if (maybeTriggerFault()) return;
      const td = msg.params.textDocument;
      const key = findDocByUri(td.uri);
      const nextText = msg.params.contentChanges?.[msg.params.contentChanges.length - 1]?.text ?? "";
      docs.set(key, { version: td.version, text: nextText });
      if (!hangAfterInit) {
        pushFor(key, td.version);
        if (nextText.includes("XBAD:")) {
          for (const [otherUri, otherDoc] of docs) {
            if (otherUri !== key) pushFor(otherUri, otherDoc.version, siblingDelayMs);
          }
        }
      }
      return;
    }
    case "textDocument/didClose": {
      const key = findDocByUri(msg.params.textDocument.uri);
      docs.delete(key);
      return;
    }
    case "workspace/didChangeWatchedFiles": {
      return;
    }
    case "textDocument/diagnostic": {
      if (maybeTriggerFault()) return;
      if (hangAfterInit) return;
      const key = findDocByUri(msg.params.textDocument.uri);
      const doc = docs.get(key);
      if (noAnswerOn && doc && doc.text.includes(noAnswerOn)) return;
      const items = allDiagnosticsFor(key);
      const reply = () => {
        send({
          id: msg.id,
          result: { kind: "full", items },
        });
      };
      const wait = slowOn && doc && doc.text.includes(slowOn) ? slowMs : delayAfterInitMs;
      if (wait > 0) setTimeout(reply, wait);
      else reply();
      return;
    }
    case "$/cancelRequest": {
      return;
    }
    case "shutdown": {
      if (slowShutdownMs > 0) setTimeout(() => send({ id: msg.id, result: null }), slowShutdownMs);
      else send({ id: msg.id, result: null });
      return;
    }
    case "exit": {
      process.exit(0);
    }
    default: {
      if (msg.id !== undefined) {
        send({ id: msg.id, error: { code: -32601, message: "Method not found" } });
      }
    }
  }
}

let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) return;
    const header = buf.subarray(0, end).toString("latin1");
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (!match) return;
    const len = Number(match[1]);
    if (buf.length < end + 4 + len) return;
    const body = buf.subarray(end + 4, end + 4 + len).toString("utf8");
    buf = buf.subarray(end + 4 + len);
    handleMessage(JSON.parse(body));
  }
});

// Keep rootPath referenced for debugging.
void rootPath;
void join;
