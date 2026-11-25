import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { encodeMessage, createLineDecoder } from "../src/protocol/framing.ts";
import { isPipeEndpoint, listenDaemon, type Channel } from "../src/daemon/transport.ts";

function socketPath(): { dir: string; endpoint: string } {
  const dir = mkdtempSync(join(tmpdir(), "daemon-transport-"));
  return { dir, endpoint: join(dir, "daemon.sock") };
}

function connectSocket(endpoint: string): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = connect(endpoint);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

function readOne(socket: Socket): Promise<unknown> {
  const decoder = createLineDecoder();
  return new Promise<unknown>((resolve, reject) => {
    socket.on("data", (chunk: Buffer) => {
      for (const decoded of decoder.push(chunk)) {
        if (decoded.ok) {
          resolve(decoded.message);
          return;
        }
        reject(new Error(decoded.error.code));
        return;
      }
    });
    socket.once("error", reject);
  });
}

describe("daemon transport", () => {
  test("isPipeEndpoint only matches Windows pipe prefixes", () => {
    expect(isPipeEndpoint("\\\\.\\pipe\\koichi-abc")).toBe(true);
    expect(isPipeEndpoint("/tmp/daemon.sock")).toBe(false);
  });

  test("socket listener echoes a line between server channel and client", async () => {
    const { dir, endpoint } = socketPath();
    const listener = await listenDaemon(endpoint);
    try {
      let serverCh: Channel | null = null;
      listener.onConnection((ch) => {
        serverCh = ch;
      });
      const client = await connectSocket(endpoint);
      const line = encodeMessage({ jsonrpc: "2.0", id: 1, method: "ping", params: {} });
      const seen = readOne(client);
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(serverCh).not.toBeNull();
      serverCh!.send(line);
      const msg = (await seen) as { method: string };
      expect(msg.method).toBe("ping");
      expect(typeof serverCh!.bufferedBytes()).toBe("number");
      client.destroy();
      serverCh!.close();
    } finally {
      await listener.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("server channel receives client data and observes close", async () => {
    const { dir, endpoint } = socketPath();
    const listener = await listenDaemon(endpoint);
    try {
      const received: Buffer[] = [];
      let closed = false;
      listener.onConnection((ch) => {
        ch.onData((chunk) => received.push(chunk));
        ch.onClose(() => {
          closed = true;
        });
      });
      const client = await connectSocket(endpoint);
      client.write(encodeMessage({ jsonrpc: "2.0", id: 2, method: "hello", params: {} }));
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      expect(received.length).toBeGreaterThan(0);
      client.destroy();
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      expect(closed).toBe(true);
    } finally {
      await listener.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("close removes the socket file", async () => {
    const { dir, endpoint } = socketPath();
    const listener = await listenDaemon(endpoint);
    await listener.close();
    if (process.platform !== "win32") {
      const { existsSync } = await import("node:fs");
      expect(existsSync(endpoint)).toBe(false);
    }
    rmSync(dir, { recursive: true, force: true });
  });
});
