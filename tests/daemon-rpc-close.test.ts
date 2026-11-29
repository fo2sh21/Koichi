import { afterAll, describe, expect, test } from "bun:test";
import { createServer, connect, type Server, type Socket } from "node:net";
import { encodeMessage } from "../src/protocol/framing.ts";
import { attach } from "./daemon-rpc.ts";

let server: Server | null = null;
afterAll(async () => {
  if (server) await new Promise<void>((done) => server!.close(() => done()));
});

function startServer(onConnection: (sock: Socket) => void): Promise<number> {
  return new Promise<number>((resolve) => {
    server = createServer(onConnection);
    server.listen(0, "127.0.0.1", () => {
      resolve((server!.address() as { port: number }).port);
    });
  });
}

function dialTcp(port: number): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

describe("daemon-rpc close", () => {
  test("reply() rejects promptly when the server closes the connection", async () => {
    const port = await startServer((sock) => {
      setTimeout(() => sock.destroy(), 20);
    });
    const rpc = attach(await dialTcp(port));
    const t0 = Date.now();
    await expect(rpc.reply()).rejects.toThrow("connection closed");
    expect(Date.now() - t0).toBeLessThan(10000);
    rpc.close();
  });

  test("reply() rejects immediately after close()", async () => {
    const port = await startServer(() => {});
    const rpc = attach(await dialTcp(port));
    rpc.close();
    await expect(rpc.reply()).rejects.toThrow("connection closed");
  });

  test("a message buffered before the close still resolves", async () => {
    const port = await startServer((sock) => {
      sock.write(encodeMessage({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
      setTimeout(() => sock.destroy(), 20);
    });
    const rpc = attach(await dialTcp(port));
    const msg = await rpc.reply();
    expect(msg["id"]).toBe(1);
    rpc.close();
  });
});
