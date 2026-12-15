import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { openLog } from "../src/core/event-log.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { scripted } from "../tests/scripted-provider.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function dial(endpoint: string): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = connect(endpoint);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

// wi-7: DEFAULT_MAX_LINE_BYTES (4MiB) caps the wire frame while FilesWriteParams
// allows content up to 4MiB, so a legal-maximum request can exceed the frame cap
// (envelope overhead) and the connection is failFast-closed with error id null,
// forcing every in-flight call on that connection to fail. SAFE: the oversize
// request gets an error reply with its own id and the connection survives.
describe("wi-7 a near-maximum request kills the whole connection", () => {
  test("oversize request gets an id-tagged error and the connection survives", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-wi7-"));
    dirs.push(base);
    const stateDir = join(base, "state");
    mkdirSync(stateDir, { recursive: true });
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: () => scripted([]), pollMs: 25 });
    try {
      const socket = await dial(daemon.endpoint);
      const decoder = createLineDecoder();
      const msgs: Record<string, unknown>[] = [];
      let closed = false;
      socket.on("data", (chunk: Buffer) => {
        for (const decoded of decoder.push(chunk)) {
          if (decoded.ok) msgs.push(decoded.message as Record<string, unknown>);
        }
      });
      socket.on("close", () => {
        closed = true;
      });
      const waitFor = (pred: (m: Record<string, unknown>) => boolean, ms: number): Promise<Record<string, unknown> | null> =>
        new Promise((resolve) => {
          const start = Date.now();
          const tick = () => {
            const hit = msgs.find(pred);
            if (hit) return resolve(hit);
            if (Date.now() - start > ms) return resolve(null);
            setTimeout(tick, 10);
          };
          tick();
        });
      socket.write(encodeMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] } }));
      await waitFor((m) => (m as { id?: unknown }).id === 1, 10000);
      const pad = "x".repeat(4.5 * 1024 * 1024);
      socket.write(encodeMessage({ jsonrpc: "2.0", id: 9, method: "sessions.get", params: { sessionId: "nope", pad } }));
      const reply = await waitFor((m) => (m as { id?: unknown }).id === 9, 3500);
      expect([closed, reply]).toEqual([false, expect.anything()]);
      socket.destroy();
    } finally {
      await daemon.close();
      db.close();
    }
  });
});
