import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ALLOWED_LSP_METHODS, LspClient } from "../src/index/lsp/client.ts";
import { uriToAllowedFile, DiagnosticStore } from "../src/index/lsp/protocol.ts";

const FAKE_SERVER = resolve(import.meta.dir, "fixtures", "lsp", "fake-server.mjs");
const temps: string[] = [];

function makeTemp(): { root: string; state: string; aux: string } {
  const base = mkdtempSync(join(tmpdir(), "koichi-lsp-client-"));
  temps.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  const aux = join(base, "aux");
  for (const d of [root, state, aux]) mkdirSync(d, { recursive: true });
  return { root, state, aux };
}

function readLog(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timed out waiting for condition");
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("LspClient", () => {
  test("supports pull mode and logs only allowed outgoing methods", async () => {
    const { root, state, aux } = makeTemp();
    const logPath = join(aux, "methods.jsonl");
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "const ok = 1;\n");

    const client = new LspClient({
      file: process.execPath,
      args: [FAKE_SERVER, "--mode=pull", `--log=${logPath}`],
      projectRoot: root,
      stateDir: state,
    });
    try {
      await client.initialize();
      expect(client.mode).toBe("pull");
      client.didOpen(fileA, "typescript", "const ok = 1;\n");
      const r1 = await client.diagnosticsFor(fileA, { timeoutMs: 1000 });
      expect(r1).toEqual({ status: "ok", diagnostics: [] });

      client.didChange(fileA, "const x = 1; // BAD:type mismatch\n");
      const r2 = await client.diagnosticsFor(fileA, { timeoutMs: 1000 });
      expect(r2.status).toBe("ok");
      if (r2.status === "ok") {
        expect(r2.diagnostics).toHaveLength(1);
        expect(r2.diagnostics[0]!.message).toBe("type mismatch");
        expect(r2.diagnostics[0]!.file).toBe("a.ts");
      }

      client.didChangeWatchedFiles([{ abs: fileA, type: 2 }]);
      client.didClose(fileA);
      await client.close();

      const allowed = new Set<string>(ALLOWED_LSP_METHODS);
      const sent = readLog(logPath).filter((e) => e.kind === "request" || e.kind === "notification");
      expect(sent.length).toBeGreaterThan(0);
      for (const entry of sent) {
        expect(allowed.has(String(entry.method))).toBe(true);
      }
    } finally {
      await client.close();
    }
  });

  test("supports push mode, ignores stale pushes, and matches varied URI encodings", async () => {
    const { root, state, aux } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "ok\n");

    const client = new LspClient({
      file: process.execPath,
      args: [FAKE_SERVER, "--mode=push", "--stale-push", "--uri-style=encoded"],
      projectRoot: root,
      stateDir: state,
    });
    try {
      await client.initialize();
      expect(client.mode).toBe("push");
      client.didOpen(fileA, "typescript", "ok\n");
      const r1 = await client.diagnosticsFor(fileA, { timeoutMs: 1000, expectedVersion: 1 });
      expect(r1).toEqual({ status: "ok", diagnostics: [] });

      const v2 = client.didChange(fileA, "// BAD:fresh error\n");
      expect(v2).toBe(2);
      const r2 = await client.diagnosticsFor(fileA, { timeoutMs: 1000, expectedVersion: v2 });
      expect(r2.status).toBe("ok");
      if (r2.status === "ok") {
        expect(r2.diagnostics.map((d) => d.message)).toEqual(["fresh error"]);
      }
    } finally {
      await client.close();
    }
  });

  test("supports versionless push arriving after didChange", async () => {
    const { root, state } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "ok\n");

    const client = new LspClient({
      file: process.execPath,
      args: [FAKE_SERVER, "--mode=push-noversion"],
      projectRoot: root,
      stateDir: state,
    });
    try {
      await client.initialize();
      client.didOpen(fileA, "typescript", "ok\n");
      const r1 = await client.diagnosticsFor(fileA, { timeoutMs: 1000, expectedVersion: 1 });
      expect(r1).toEqual({ status: "ok", diagnostics: [] });

      client.didChange(fileA, "// BAD:noversion err\n");
      const r2 = await client.diagnosticsFor(fileA, { timeoutMs: 1000 });
      expect(r2.status).toBe("ok");
      if (r2.status === "ok") {
        expect(r2.diagnostics.map((d) => d.message)).toEqual(["noversion err"]);
      }
    } finally {
      await client.close();
    }
  });

  test("strips secrets and project PATH entries from child env and runs in state dir cwd", async () => {
    const { root, state, aux } = makeTemp();
    const envOut = join(aux, "env.json");
    const cwdOut = join(aux, "cwd.txt");
    const fakeKey = ["sk", "fake", "secret", "123456"].join("-");
    const projectBin = join(root, "node_modules", ".bin");
    mkdirSync(projectBin, { recursive: true });
    const pathDelim = process.platform === "win32" ? ";" : ":";
    const env: Record<string, string | undefined> = {
      ...process.env,
      OPENAI_API_KEY: fakeKey,
      CUSTOM_PLANTED_SECRET: fakeKey,
      PATH: [projectBin, process.env.PATH ?? ""].join(pathDelim),
    };

    const client = new LspClient({
      file: process.execPath,
      args: [FAKE_SERVER, "--mode=pull", `--env-out=${envOut}`, `--cwd-out=${cwdOut}`],
      projectRoot: root,
      stateDir: state,
      env,
    });
    try {
      await client.initialize();
      await waitFor(() => existsSync(envOut) && existsSync(cwdOut));
      const childEnv = JSON.parse(readFileSync(envOut, "utf8")) as Record<string, string>;
      expect(childEnv.OPENAI_API_KEY).toBeUndefined();
      expect(childEnv.CUSTOM_PLANTED_SECRET).toBeUndefined();
      const childPath = Object.entries(childEnv).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
      expect(childPath.toLowerCase()).not.toContain(projectBin.toLowerCase());
      const childCwd = realpathSync(readFileSync(cwdOut, "utf8").trim());
      expect(childCwd.toLowerCase().startsWith(realpathSync(state).toLowerCase())).toBe(true);
      expect(childCwd.toLowerCase()).not.toContain(realpathSync(root).toLowerCase());
    } finally {
      await client.close();
    }
  });

  test("answers applyEdit with applied:false, configuration with nulls, and unknown with -32601", async () => {
    const { root, state, aux } = makeTemp();
    const target = join(root, "untouched.ts");
    const logPath = join(aux, "replies.jsonl");
    writeFileSync(target, "original\n");

    const client = new LspClient({
      file: process.execPath,
      args: [
        FAKE_SERVER,
        "--mode=pull",
        `--log=${logPath}`,
        `--apply-edit=${target}`,
        "--ask-config",
        "--ask-unknown",
      ],
      projectRoot: root,
      stateDir: state,
    });
    try {
      await client.initialize();
      await waitFor(() => readLog(logPath).filter((e) => e.kind === "reply").length === 3);
      const replies = readLog(logPath).filter((e) => e.kind === "reply");
      expect(replies.some((r) => (r.result as { applied?: boolean } | undefined)?.applied === false)).toBe(true);
      expect(replies.some((r) => Array.isArray(r.result) && r.result.length === 2 && r.result.every((v) => v === null))).toBe(true);
      expect(replies.some((r) => (r.error as { code?: number } | undefined)?.code === -32601)).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("original\n");
    } finally {
      await client.close();
    }
  });

  test("drops push diagnostics outside project root and on .env files", async () => {
    const { root, state, aux } = makeTemp();
    const fileA = join(root, "a.ts");
    const envFile = join(root, ".env");
    const outsideFile = join(aux, "outside.ts");
    writeFileSync(fileA, "ok\n");
    writeFileSync(envFile, "A=1\n");
    writeFileSync(outsideFile, "export {};\n");
    const seen: string[] = [];

    const client = new LspClient({
      file: process.execPath,
      args: [FAKE_SERVER, "--mode=push", `--extra-diag=${pathToFileURL(outsideFile).href}`],
      projectRoot: root,
      stateDir: state,
      onPush: (key) => seen.push(key),
    });
    try {
      await client.initialize();
      client.didOpen(fileA, "typescript", "ok\n");
      const r1 = await client.diagnosticsFor(fileA, { timeoutMs: 1000, expectedVersion: 1 });
      expect(r1).toEqual({ status: "ok", diagnostics: [] });
      expect(seen.every((k) => !k.includes("outside.ts") && !k.includes(".env"))).toBe(true);
    } finally {
      await client.close();
    }

    const client2 = new LspClient({
      file: process.execPath,
      args: [FAKE_SERVER, "--mode=push", `--extra-diag=${pathToFileURL(envFile).href}`],
      projectRoot: root,
      stateDir: state,
      onPush: (key) => seen.push(key),
    });
    try {
      await client2.initialize();
      client2.didOpen(fileA, "typescript", "ok\n");
      await client2.diagnosticsFor(fileA, { timeoutMs: 1000, expectedVersion: 1 });
      expect(seen.every((k) => !k.includes(".env"))).toBe(true);
    } finally {
      await client2.close();
    }
  });

  test("clears the pull cache on change and refuses a future push version", () => {
    const store = new DiagnosticStore();
    const key = "k";
    store.open(key, "file:///a.ts");
    const parsed = [{ file: "a.ts", line: 1, column: 1, severity: "error" as const, message: "old" }];
    store.setPull(key, parsed);
    store.change(key, "file:///a.ts");
    expect(store.getPull(key)).toBeUndefined();
    expect(store.recordPush(key, 99, parsed)).toBe(false);
    expect(store.latestPush(key)).toBeUndefined();
    expect(store.recordPush(key, 2, parsed)).toBe(true);
    expect(store.latestPush(key)).toEqual(parsed);
  });

  test("ignores publishDiagnostics for files that are not open on the client", async () => {
    const { root, state, aux } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "ok\n");
    const script = join(aux, "ghost-push.mjs");
    writeFileSync(
      script,
      `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const root = process.argv[2];
let buf = Buffer.alloc(0);
function send(msg) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
}
function push(uri, version, message) {
  send({
    method: "textDocument/publishDiagnostics",
    params: {
      uri,
      version,
      diagnostics: [
        { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message },
      ],
    },
  });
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
      send({ id: msg.id, result: { capabilities: { textDocumentSync: 1 } } });
    } else if (msg.method === "textDocument/didOpen") {
      push(pathToFileURL(join(root, "ghost.ts")).href, 1, "ghost error");
      push(msg.params.textDocument.uri, 1, "open message");
    } else if (msg.method === "shutdown") {
      send({ id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`,
      "utf8",
    );
    const answered: number[] = [];
    const seen: string[] = [];
    const client = new LspClient({
      file: process.execPath,
      args: [script, root],
      projectRoot: root,
      stateDir: state,
      onAnswered: () => answered.push(1),
      onPush: (key) => seen.push(key),
    });
    try {
      await client.initialize();
      answered.length = 0;
      client.didOpen(fileA, "typescript", "ok\n");
      await waitFor(() => seen.length > 0);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain("a.ts");
      expect(answered).toHaveLength(1);
      expect(client.latestPush(join(root, "ghost.ts"))).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  test("refuses remote hosts, device paths, and outside files without touching the disk", () => {
    const { root, aux } = makeTemp();
    const inside = join(root, "a.ts");
    const outside = join(aux, "a.ts");
    writeFileSync(inside, "const a = 1;\n");
    writeFileSync(outside, "const a = 1;\n");
    const rootReal = realpathSync(root);
    const calls: string[] = [];
    const record = (abs: string): string => {
      calls.push(abs);
      return abs;
    };
    const floor = () => false;
    const refused = [
      "file://evil.example/share/a.ts",
      "file:////evil.example/share/a.ts",
      "file:////host/share/x",
      "file:///\\\\?\\C:\\a.ts",
      "file:///%5C%5C%3F%5CC:%5Ca.ts",
      "file:///\\\\.\\pipe\\x",
      pathToFileURL(outside).href,
    ];
    for (const uri of refused) {
      expect(uriToAllowedFile(uri, rootReal, floor, record)).toBeNull();
    }
    expect(calls).toEqual([]);
    const allowed = uriToAllowedFile(pathToFileURL(inside).href, rootReal, floor, record);
    expect(allowed?.rel).toBe("a.ts");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.toLowerCase()).toBe(inside.toLowerCase());
  });

  test("stops server on garbage frame, huge frame, and >2000 diagnostics flood", async () => {
    for (const flag of ["--garbage", "--huge-frame", "--flood=2001"]) {
      const { root, state } = makeTemp();
      const fileA = join(root, "a.ts");
      writeFileSync(fileA, "ok\n");
      const client = new LspClient({
        file: process.execPath,
        args: [FAKE_SERVER, "--mode=pull", flag],
        projectRoot: root,
        stateDir: state,
      });
      await client.initialize();
      client.didOpen(fileA, "typescript", "ok\n");
      const res = await client.diagnosticsFor(fileA, { timeoutMs: 1000 });
      expect(res.status).toBe("unavailable");
      await client.exited;
      expect(client.endReason).not.toBeNull();
    }
  });
});
