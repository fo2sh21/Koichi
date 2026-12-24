import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { attach, createSession, dial, initialize, type RpcClient } from "./daemon-rpc.ts";

export type HeldCallSpec = { name: string; args: unknown };
type Item = Record<string, any>;

/** A smart-mode daemon session whose reviewer holds every call it is asked about, unless `review` says otherwise. */
export async function heldSession(turns: HeldCallSpec[][], opts: { mode?: string; review?: () => string; db?: ReturnType<typeof openLog>; base?: string } = {}) {
  const base = opts.base ?? realpathSync(mkdtempSync(join(tmpdir(), "lma-held-")));
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = opts.db ?? openLog(":memory:");
  const agentBodies: string[] = [];
  let reviews = 0;
  let next = 0;
  let n = 0;
  const providerFactory = () =>
    createStubProvider((req: CompiledRequest) => {
      const body = JSON.stringify(req.body ?? {});
      if (body.includes("You review one proposed tool call")) {
        reviews++;
        return stubTurn({ text: JSON.stringify({ verdict: opts.review?.() ?? "hold", reason: "needs a person" }), usage: { inputTokens: 3, outputTokens: 2 } });
      }
      agentBodies.push(body);
      const calls = turns[next++] ?? [];
      return calls.length === 0 ? stubTurn({ text: "finished" }) : stubTurn({ calls: calls.map((c) => ({ id: `c${n++}`, name: c.name, args: c.args })) });
    });
  const start = () => startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory, pollMs: 25 });
  // A daemon that just closed can keep its pipe name for a moment.
  const retry = async (left: number): ReturnType<typeof start> =>
    start().catch(async (e) => {
      if (left === 0) throw e;
      await Bun.sleep(100);
      return retry(left - 1);
    });
  const daemon = await retry(opts.db ? 50 : 0);
  const connect = async (): Promise<RpcClient> => {
    const c = attach(await dial(daemon.endpoint));
    await initialize(c);
    return c;
  };
  const client = await connect();
  let id = 10;
  const ask = async (method: string, params: unknown, c = client): Promise<any> => {
    c.call(method, params, ++id);
    const res = await c.reply();
    if (res["error"]) throw Object.assign(new Error(JSON.stringify(res["error"])), { rpc: res["error"] });
    return res["result"];
  };
  const sessionId = await createSession(client, 2, root, opts.mode ?? "smart");
  await ask("sessions.subscribe", { sessionId });
  const until = async (done: (i: Item) => boolean, c = client): Promise<Item[]> => {
    const items: Item[] = [];
    for (;;) {
      const m = await c.notif();
      if (m.method !== "event") continue;
      const item = m.params["item"] as Item;
      items.push(item);
      if (done(item)) return items;
    }
  };
  const turn = async (text: string): Promise<Item[]> => {
    const { turnId } = await ask("prompt", { sessionId, text });
    return until((i) => i["type"] === "turn.ended" && i["turnId"] === turnId);
  };
  const held = async (c = client): Promise<Item[]> => (await ask("held.list", { sessionId }, c)).held;
  const answer = async (h: Item, decision: "yes" | "no", extra: Item = {}, c = client): Promise<string> => {
    const { via, autoApprovedBy, ...one } = extra;
    const params = { sessionId, answers: [{ heldId: h["heldId"], argHash: h["argHash"], decision, ...one }], ...(via ? { via } : {}), ...(autoApprovedBy ? { autoApprovedBy } : {}) };
    return (await ask("held.respond", params, c)).results[0].outcome;
  };
  const events = (kind: string): Item[] =>
    (db.query("SELECT id, run_id, payload FROM events WHERE kind = ? ORDER BY id").all(kind) as { id: number; run_id: string; payload: string }[]).map((r) => ({
      id: r.id,
      runId: r.run_id,
      ...JSON.parse(r.payload),
    }));
  const close = async (): Promise<void> => {
    client.close();
    await daemon.close();
    rmSync(base, { recursive: true, force: true });
  };
  return { turns, base, root, stateDir, db, daemon, client, connect, ask, sessionId, until, turn, held, answer, events, agentBodies, reviews: () => reviews, close };
}

/** A command that only the reviewer can judge, and that leaves a file behind when it runs. */
export function stamp(path: string, value = "done"): HeldCallSpec {
  return { name: "run_cmd", args: { command: `powershell -NoProfile -c "Set-Content -LiteralPath '${path}' -Value ${value} -NoNewline"` } };
}
