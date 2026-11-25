import { describe, test, expect } from "bun:test";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import { METHOD_NOT_FOUND, createConnection, type Channel, type ConnectionHandlers } from "../src/daemon/connection.ts";

function makePair(): { a: Channel; b: Channel } {
  let aData: ((chunk: Buffer) => void) | null = null;
  let bData: ((chunk: Buffer) => void) | null = null;
  let aClose: (() => void) | null = null;
  let bClose: (() => void) | null = null;
  let aClosed = false;
  let bClosed = false;
  const a: Channel = {
    kind: "socket",
    send(line: string): void {
      if (bClosed) return;
      bData?.(Buffer.from(line));
    },
    bufferedBytes: () => 0,
    onData: (cb) => {
      aData = cb;
    },
    onClose: (cb) => {
      aClose = cb;
    },
    close(): void {
      if (aClosed) return;
      aClosed = true;
      bClose?.();
    },
  };
  const b: Channel = {
    kind: "socket",
    send(line: string): void {
      if (aClosed) return;
      aData?.(Buffer.from(line));
    },
    bufferedBytes: () => 0,
    onData: (cb) => {
      bData = cb;
    },
    onClose: (cb) => {
      bClose = cb;
    },
    close(): void {
      if (bClosed) return;
      bClosed = true;
      aClose?.();
    },
  };
  return { a, b };
}

interface Client {
  send(obj: unknown): void;
  sendRaw(line: string): void;
  next(): Promise<Record<string, unknown>>;
}

function makeClient(ch: Channel): Client {
  const decoder = createLineDecoder();
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];
  ch.onData((chunk) => {
    for (const decoded of decoder.push(chunk)) {
      if (!decoded.ok) continue;
      const msg = decoded.message as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else queue.push(msg);
    }
  });
  return {
    send(obj: unknown): void {
      ch.send(encodeMessage(obj));
    },
    sendRaw(line: string): void {
      ch.send(line);
    },
    next(): Promise<Record<string, unknown>> {
      const msg = queue.shift();
      if (msg) return Promise.resolve(msg);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

function handlers(overrides: Partial<ConnectionHandlers> = {}): ConnectionHandlers {
  return {
    daemonVersion: "test-0",
    capabilities: ["event.replay"],
    onRequest: (method: string) => {
      if (method === "sessions.subscribe") return { cursor: 0 };
      throw Object.assign(new Error(`method not implemented: ${method}`), { code: METHOD_NOT_FOUND });
    },
    ...overrides,
  };
}

function initialize(client: Client, id: unknown = 1, range = { min: 1, max: 1 }): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: range,
      client: { name: "test-client", version: "0", kind: "human" },
      capabilities: [],
    },
  });
}

describe("daemon connection", () => {
  test("requests before initialize fail with invalid_state", async () => {
    const { a, b } = makePair();
    const server = createConnection(b, handlers());
    const client = makeClient(a);
    client.send({ jsonrpc: "2.0", id: 1, method: "sessions.subscribe", params: { sessionId: "s" } });
    const reply = await client.next();
    expect(reply["id"]).toBe(1);
    expect((reply["error"] as { code: number }).code).toBe(-32005);
    server.close();
  });

  test("initialize handshake returns version, capabilities, and challenge", async () => {
    const { a, b } = makePair();
    const conn = createConnection(b, handlers());
    const client = makeClient(a);
    initialize(client);
    const reply = await client.next();
    const result = reply["result"] as Record<string, unknown>;
    expect(result["protocolVersion"]).toBe(1);
    expect((result["daemon"] as { version: string }).version).toBe("test-0");
    expect(result["capabilities"]).toEqual(["event.replay"]);
    expect(typeof result["challenge"]).toBe("string");
    expect(conn.initialized).toBe(true);
    conn.close();
  });

  test("second initialize fails and unknown methods map to method_not_found", async () => {
    const { a, b } = makePair();
    const conn = createConnection(b, handlers());
    const client = makeClient(a);
    initialize(client);
    await client.next();
    initialize(client, 2);
    const dup = await client.next();
    expect((dup["error"] as { code: number }).code).toBe(-32005);
    client.send({ jsonrpc: "2.0", id: 3, method: "nope.unknown", params: {} });
    const unknown = await client.next();
    expect((unknown["error"] as { code: number }).code).toBe(-32601);
    conn.close();
  });

  test("version mismatch fails fast and closes the connection", async () => {
    const { a, b } = makePair();
    let closed = false;
    a.onClose(() => {
      closed = true;
    });
    createConnection(b, handlers());
    const client = makeClient(a);
    initialize(client, 1, { min: 999, max: 999 });
    const reply = await client.next();
    expect((reply["error"] as { code: number }).code).toBe(-32006);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(true);
  });

  test("malformed JSON and non-JSON-RPC lines map to framing errors", async () => {
    const { a, b } = makePair();
    const conn = createConnection(b, handlers());
    const client = makeClient(a);
    client.sendRaw("{not json\n");
    const parseErr = await client.next();
    expect((parseErr["error"] as { code: number }).code).toBe(-32700);
    client.sendRaw("[1,2,3]\n");
    const rpcErr = await client.next();
    expect((rpcErr["error"] as { code: number }).code).toBe(-32600);
    conn.close();
  });

  test("oversize lines fail fast and close the connection", async () => {
    const { a, b } = makePair();
    let closed = false;
    a.onClose(() => {
      closed = true;
    });
    createConnection(b, handlers());
    const client = makeClient(a);
    client.sendRaw(`{"jsonrpc":"2.0","id":1,"method":"x","params":"${"y".repeat(5 * 1024 * 1024)}"}\n`);
    const reply = await client.next();
    expect((reply["error"] as { code: number }).code).toBe(-32600);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(true);
  });

  test("client notifications get no reply and handler errors stay open", async () => {
    const { a, b } = makePair();
    const conn = createConnection(
      b,
      handlers({
        onRequest: () => {
          throw new Error("boom");
        },
      }),
    );
    const client = makeClient(a);
    initialize(client);
    await client.next();
    client.send({ jsonrpc: "2.0", method: "event", params: {} });
    client.send({ jsonrpc: "2.0", id: 9, method: "sessions.subscribe", params: { sessionId: "s" } });
    const reply = await client.next();
    expect((reply["error"] as { code: number }).code).toBe(-32603);
    expect(conn.initialized).toBe(true);
    conn.close();
  });
});
