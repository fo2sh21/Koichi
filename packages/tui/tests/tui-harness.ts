import { createTestRenderer } from "@opentui/core/testing";
import { attachTui } from "../src/app.ts";
import { TuiStore } from "../src/store.ts";
import type { DaemonClient, Notification } from "../../../src/client/types.ts";
import { validateRequest } from "../../../src/protocol/registry.ts";

export interface RecordedCall {
  method: string;
  params: unknown;
}

export function makeFakeClient(responses: Record<string, (params: unknown) => unknown>): {
  client: DaemonClient;
  calls: RecordedCall[];
  push(n: Notification): void;
} {
  const calls: RecordedCall[] = [];
  const queue: Notification[] = [];
  let wake: (() => void) | null = null;
  const client: DaemonClient = {
    hello: {},
    auth: null,
    async request<T>(method: string, params: unknown): Promise<T> {
      calls.push({ method, params });
      const valid = validateRequest(method, params);
      if (!valid.ok) throw new Error(`${method}: ${valid.message}`);
      if (method === "prompt") return { disposition: "started", turnId: "t9" } as T;
      if (method === "approvals.respond") return { accepted: true } as T;
      const respond = responses[method];
      if (respond) return respond(params) as T;
      return {} as T;
    },
    notifications(): AsyncIterable<Notification> {
      const next = async (): Promise<IteratorResult<Notification>> => {
        while (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
        return { value: queue.shift()!, done: false };
      };
      return {
        [Symbol.asyncIterator](): AsyncIterator<Notification> {
          return { next };
        },
      };
    },
    closed: new Promise<void>(() => {}),
    async close(): Promise<void> {},
  };
  return {
    client,
    calls,
    push(n: Notification): void {
      queue.push(n);
      if (wake) wake();
    },
  };
}

export function ev(cursor: number, item: Record<string, unknown>, sessionId = "s1"): Notification {
  return { method: "event", params: { sessionId, cursor, item } };
}

export type Setup = Awaited<ReturnType<typeof createTestRenderer>>;
export type Fake = ReturnType<typeof makeFakeClient>;

export async function mount(responses: Record<string, (params: unknown) => unknown> = {}, width = 70): Promise<{
  setup: Setup;
  fake: Fake;
  attached: ReturnType<typeof attachTui>;
}> {
  const setup = await createTestRenderer({ width, height: 30, exitOnCtrlC: false });
  const fake = makeFakeClient(responses);
  const store = new TuiStore("s1");
  const attached = attachTui(fake.client, "s1", store, setup.renderer);
  setup.renderer.root.add(attached.root);
  return { setup, fake, attached };
}

export async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("waitFor timed out");
}

export async function waitForFrame(setup: Setup, predicate: (frame: string) => boolean): Promise<void> {
  for (let i = 0; i < 40; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      if (predicate(setup.captureCharFrame())) return;
    } catch { /* renderer busy, retry */ }
  }
  throw new Error("waitForFrame timed out");
}

export function lastCall(fake: Fake, method: string): RecordedCall | undefined {
  const found = fake.calls.filter((c) => c.method === method);
  return found[found.length - 1];
}
