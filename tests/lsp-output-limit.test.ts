import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LspClient } from "../src/index/lsp/client.ts";

const temps: string[] = [];

function makeTemp(): { root: string; state: string; aux: string } {
  const base = mkdtempSync(join(tmpdir(), "koichi-lsp-output-"));
  temps.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  const aux = join(base, "aux");
  for (const d of [root, state, aux]) mkdirSync(d, { recursive: true });
  return { root, state, aux };
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

const CHATTY_SERVER = `
let buf = Buffer.alloc(0);
function send(msg) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
}
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const end = buf.indexOf("\\r\\n\\r\\n");
    if (end < 0) return;
    const match = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, end).toString("latin1"));
    if (!match) return;
    const len = Number(match[1]);
    if (buf.length < end + 4 + len) return;
    const msg = JSON.parse(buf.subarray(end + 4, end + 4 + len).toString("utf8"));
    buf = buf.subarray(end + 4 + len);
    if (msg.method === "initialize") {
      const id = msg.id;
      const line = "W".repeat(64 * 1024) + "\\n";
      let i = 0;
      const pump = () => {
        if (i++ < 140) {
          if (process.stderr.write(line)) setImmediate(pump);
          else process.stderr.once("drain", pump);
        } else {
          send({ id, result: { capabilities: { textDocumentSync: 1, diagnosticProvider: {} } } });
        }
      };
      pump();
    } else if (msg.method === "textDocument/diagnostic") {
      send({ id: msg.id, result: { kind: "full", items: [] } });
    } else if (msg.method === "shutdown") {
      send({ id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`;

describe("language server output limit", () => {
  test("a server logging more than 9 MB to stderr stays alive", async () => {
    const { root, state, aux } = makeTemp();
    const script = join(aux, "chatty.mjs");
    const fileA = join(root, "a.ts");
    writeFileSync(script, CHATTY_SERVER, "utf8");
    writeFileSync(fileA, "const a = 1;\n", "utf8");
    const client = new LspClient({
      file: process.execPath,
      args: [script],
      projectRoot: root,
      stateDir: state,
      startLimitMs: 10_000,
    });
    try {
      await client.initialize();
      expect(client.isReady).toBe(true);
      client.didOpen(fileA, "typescript", "const a = 1;\n");
      expect(await client.diagnosticsFor(fileA, { timeoutMs: 2000 })).toEqual({ status: "ok", diagnostics: [] });
      expect(client.isReady).toBe(true);
    } finally {
      await client.close();
    }
  }, 15_000);
});
