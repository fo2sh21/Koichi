import type { ChildProcess } from "node:child_process";
import { connectDaemon } from "../../../src/runtime/daemon-connect.ts";
import type { DaemonClient } from "../../../src/client/types.ts";

export interface TurnEnd {
  status: string;
  answer: string;
  turnId: string;
}

export interface Driver {
  client: DaemonClient;
  events: AsyncIterator<{ method: string; params?: unknown }>;
  close(): Promise<void>;
}

export async function openDriver(stateDir: string): Promise<Driver> {
  let child: ChildProcess | null = null;
  const client = await connectDaemon(stateDir, true, undefined, (c) => {
    child = c;
  });
  return {
    client,
    events: client.notifications()[Symbol.asyncIterator](),
    close: async () => {
      await client.close().catch(() => undefined);
      const c = child as ChildProcess | null;
      if (c && c.exitCode === null && c.signalCode === null) {
        const exited = new Promise<void>((resolve) => c.once("exit", () => resolve()));
        c.kill();
        await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
      }
    },
  };
}

export async function runTurn(d: Driver, sessionId: string, text: string, timeoutMs: number): Promise<TurnEnd | null> {
  const client = d.client;
  const prompted = await client.request<{ disposition: string; turnId?: string }>("prompt", { sessionId, text });
  if (prompted.disposition !== "started" || typeof prompted.turnId !== "string") return null;
  const end: TurnEnd = { status: "closed", answer: "", turnId: prompted.turnId };
  const timer = setTimeout(() => void client.request("turn.interrupt", { sessionId }).catch(() => undefined), timeoutMs);
  try {
    for (;;) {
      const next = await d.events.next();
      if (next.done) break;
      const n = next.value;
      if (n.method !== "event") continue;
      const p = n.params as { sessionId?: unknown; item?: Record<string, unknown> | null };
      const item = p.item;
      if (p.sessionId !== sessionId || !item || item["turnId"] !== prompted.turnId) continue;
      if (item["type"] === "assistant_message" && typeof item["text"] === "string") end.answer = item["text"];
      if (item["type"] === "ask.opened") {
        end.status = "ask";
        break;
      }
      if (item["type"] === "turn.ended") {
        end.status = String(item["status"]);
        break;
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return end;
}

export async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
