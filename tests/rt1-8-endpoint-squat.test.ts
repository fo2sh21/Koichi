import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server, type Socket } from "node:net";
import { resolveDaemonEndpoint } from "../src/daemon/endpoint.ts";
import { connectSocket } from "../src/client/transports.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import { PROTOCOL_VERSION } from "../src/protocol/version.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const INFO = { name: "test", version: "0", kind: "human" } as const;

describe("wi-8 credential-less client accepts a squat endpoint", () => {
  test("handshake with an identity-less endpoint is refused", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-wi8-"));
    dirs.push(base);
    const stateDir = join(base, "state");
    mkdirSync(stateDir, { recursive: true });
    const endpoint = resolveDaemonEndpoint(stateDir);
    const server: Server = createServer((socket: Socket) => {
      const decoder = createLineDecoder();
      socket.on("data", (chunk: Buffer) => {
        for (const decoded of decoder.push(chunk)) {
          if (!decoded.ok) continue;
          const msg = decoded.message as Record<string, unknown>;
          if (msg["method"] === "initialize") {
            socket.write(
              encodeMessage({
                jsonrpc: "2.0",
                id: msg["id"] ?? null,
                result: { protocolVersion: PROTOCOL_VERSION, daemon: { version: "squat" }, capabilities: [] },
              }),
            );
          }
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(endpoint, () => resolve());
    });
    try {
      const outcome: unknown = await connectSocket(endpoint, { ...INFO }).then(
        (c) => c,
        (e: unknown) => e,
      );
      if (outcome !== null && typeof (outcome as { close?: unknown }).close === "function") {
        await (outcome as { close: () => Promise<void> }).close();
      }
      expect(outcome instanceof Error).toBe(true);
    } finally {
      server.close();
    }
  });
});
