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

function attach(socket: Socket) {
  const decoder = createLineDecoder();
  const buf: Record<string, unknown>[] = [];
  const waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; res: (m: Record<string, unknown>) => void }> = [];
  socket.on("data", (chunk: Buffer) => {
    for (const decoded of decoder.push(chunk)) {
      if (!decoded.ok) continue;
      const msg = decoded.message as Record<string, unknown>;
      const wi = waiters.findIndex((w) => w.pred(msg));
      if (wi >= 0) waiters.splice(wi, 1)[0]!.res(msg);
      else buf.push(msg);
    }
  });
  function nextMatching(pred: (m: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    const i = buf.findIndex(pred);
    if (i >= 0) return Promise.resolve(buf.splice(i, 1)[0]!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for daemon message")), 15000);
      waiters.push({ pred, res: (m) => { clearTimeout(timer); resolve(m); } });
    });
  }
  return {
    call(method: string, params: unknown, id: number): void {
      socket.write(encodeMessage({ jsonrpc: "2.0", id, method, params }));
    },
    reply(): Promise<Record<string, unknown>> {
      return nextMatching((m) => "id" in m);
    },
    close(): void {
      socket.destroy();
    },
  };
}

// wi-6: SessionsExportParams allows chunkSize 1 (schema min 1), so one client
// can make the daemon emit up to ~50M single-char export.chunk notifications,
// and streamSessionExport never checks backpressure. SAFE: chunkSize below a
// sane floor (e.g. 1024) is rejected with invalid_params.
describe("wi-6 sessions.export accepts a 1-char chunkSize", () => {
  test("chunkSize 1 is rejected with invalid_params", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-wi6-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: () => scripted([]), pollMs: 25 });
    try {
      const client = attach(await dial(daemon.endpoint));
      client.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] }, 1);
      await client.reply();
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const created = await client.reply();
      const session = (created["result"] as Record<string, unknown>)["session"] as Record<string, unknown>;
      const sessionId = session["sessionId"] as string;
      client.call("sessions.export", { sessionId, format: "markdown", chunkSize: 1 }, 4);
      const reply = await client.reply();
      expect("error" in reply).toBe(true);
      client.close();
    } finally {
      await daemon.close();
      db.close();
    }
  });
});
