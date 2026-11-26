import type { ConnectionContext } from "./connection.ts";

const MAX_PATHS = 1000;
const stores = new WeakMap<object, Map<string, Map<string, string>>>();

function keyOf(sessionId: string, ctx: ConnectionContext): string {
  return `${sessionId}\0${ctx.client?.clientId ?? "owner"}`;
}

export function recordClientRead(owner: object, sessionId: string, ctx: ConnectionContext, abs: string, hash: string): void {
  let byKey = stores.get(owner);
  if (!byKey) {
    byKey = new Map();
    stores.set(owner, byKey);
  }
  const key = keyOf(sessionId, ctx);
  let reads = byKey.get(key);
  if (!reads) {
    reads = new Map();
    byKey.set(key, reads);
  }
  reads.delete(abs);
  reads.set(abs, hash);
  if (reads.size > MAX_PATHS) {
    const oldest = reads.keys().next().value;
    if (oldest !== undefined) reads.delete(oldest);
  }
}

export function clientReadHash(owner: object, sessionId: string, ctx: ConnectionContext, abs: string): string | undefined {
  return stores.get(owner)?.get(keyOf(sessionId, ctx))?.get(abs);
}
