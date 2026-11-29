import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeMessage } from "../src/protocol/framing.ts";
import { attach } from "./daemon-rpc.ts";

const servers: Server[] = [];
const dirs: string[] = [];
afterAll(async () => {
  for (const server of servers) await new Promise<void>((done) => server.close(() => done()));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

let endpointSeq = 0;

function startServer(onConnection: (sock: Socket) => void): Promise<string> {
  endpointSeq += 1;
  const name = `lma-rpc-close-${process.pid}-${endpointSeq}`;
  let endpoint = `\\\\.\\pipe\\${name}`;
  if (process.platform !== "win32") {
    const dir = mkdtempSync(join(tmpdir(), "lma-rpcc-"));
    dirs.push(dir);
    endpoint = join(dir, "s.sock");
  }
  return new Promise<string>((resolve) => {
    const server = createServer(onConnection);
    servers.push(server);
    server.listen(endpoint, () => resolve(endpoint));
  });
}

function dialEndpoint(endpoint: string): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = connect(endpoint);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

describe("daemon-rpc close", () => {
  test("reply() rejects promptly when the server closes the connection", async () => {
    const endpoint = await startServer((sock) => {
      setTimeout(() => sock.destroy(), 20);
    });
    const rpc = attach(await dialEndpoint(endpoint));
    const t0 = Date.now();
    await expect(rpc.reply()).rejects.toThrow("connection closed");
    expect(Date.now() - t0).toBeLessThan(10000);
    rpc.close();
  });

  test("reply() rejects immediately after close()", async () => {
    const endpoint = await startServer(() => {});
    const rpc = attach(await dialEndpoint(endpoint));
    rpc.close();
    await expect(rpc.reply()).rejects.toThrow("connection closed");
  });

  test("a message buffered before the close still resolves", async () => {
    const endpoint = await startServer((sock) => {
      sock.write(encodeMessage({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
      setTimeout(() => sock.destroy(), 20);
    });
    const rpc = attach(await dialEndpoint(endpoint));
    const msg = await rpc.reply();
    expect(msg["id"]).toBe(1);
    rpc.close();
  });
});
