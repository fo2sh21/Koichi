import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { openLog, readRun } from "../src/core/event-log.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { scripted } from "./scripted-provider.ts";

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

interface Client {
  call(method: string, params: unknown, id: number): void;
  reply(): Promise<Record<string, unknown>>;
  notif(): Promise<{ method: string; params: Record<string, unknown> }>;
  close(): void;
}

function attach(socket: Socket): Client {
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
  const nextMatching = (pred: (m: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
    const i = buf.findIndex(pred);
    if (i >= 0) return Promise.resolve(buf.splice(i, 1)[0]!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for daemon message")), 15000);
      waiters.push({
        pred,
        res: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  };
  return {
    call(method, params, id): void {
      socket.write(encodeMessage({ jsonrpc: "2.0", id, method, params }));
    },
    reply(): Promise<Record<string, unknown>> {
      return nextMatching((m) => "id" in m);
    },
    async notif(): Promise<{ method: string; params: Record<string, unknown> }> {
      const m = await nextMatching((x) => !("id" in x) && typeof x["method"] === "string");
      return { method: m["method"] as string, params: m["params"] as Record<string, unknown> };
    },
    close(): void {
      socket.destroy();
    },
  };
}

async function collectTurn(client: Client, turnId: string): Promise<Record<string, unknown>> {
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId) continue;
    if (item["type"] === "turn.ended") return item;
  }
}

describe("daemon session handover", () => {
  test("second prompt continues the previous turn transcript and read-set", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-sess-ho-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    let proposedFirst = false;
    let proposedSecond = false;
    const provider = scripted((_turn, req) => {
      const body = JSON.stringify(req.body ?? {});
      if (body.includes("first-write") && !proposedFirst) {
        proposedFirst = true;
        return { proposals: [{ tool: "write_file", args: { path: "note.txt", content: "v1" } }], stopReason: "completed" };
      }
      if (body.includes("second-write") && !proposedSecond) {
        proposedSecond = true;
        return { proposals: [{ tool: "write_file", args: { path: "note.txt", content: "v2" } }], stopReason: "completed" };
      }
      return { finalAnswer: "done", stopReason: "completed" };
    });
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: () => provider, pollMs: 25 });
    const client = attach(await dial(daemon.endpoint));
    try {
      client.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] }, 1);
      await client.reply();
      client.call("sessions.create", { projectRoot: root, mode: "auto" }, 2);
      const sessionId = ((await client.reply())["result"] as { session: { sessionId: string } }).session.sessionId;
      client.call("sessions.subscribe", { sessionId }, 9);
      await client.reply();

      client.call("prompt", { sessionId, text: "first-write the file" }, 3);
      const turn1 = ((await client.reply())["result"] as { turnId: string }).turnId;
      const end1 = await collectTurn(client, turn1);
      expect(end1["status"]).toBe("succeeded");

      client.call("prompt", { sessionId, text: "second-write the file" }, 4);
      const turn2 = ((await client.reply())["result"] as { turnId: string }).turnId;
      const end2 = await collectTurn(client, turn2);
      expect(end2["status"]).toBe("succeeded");
      expect(readFileSync(join(root, "note.txt"), "utf8")).toBe("v2");

      const handover = readRun(db, turn2).find((e) => e.kind === "session.handover");
      expect(handover).toBeDefined();
      expect((JSON.parse(handover!.payload) as { fromRunId: string }).fromRunId).toBe(turn1);
      const items = projectedTranscript(db, turn2).map((r) => loadTranscriptItem(db, r.blob_ref));
      expect(items.some((i) => i.kind === "user_text" && i.text === "first-write the file")).toBe(true);
    } finally {
      client.close();
      await daemon.close();
      db.close();
    }
  });
});
