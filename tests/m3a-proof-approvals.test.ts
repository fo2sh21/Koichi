import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { scripted } from "./scripted-provider.ts";
import { attach, createSession, dial, initialize } from "./daemon-rpc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function makeDirs(prefix: string): { base: string; root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

type Item = Record<string, unknown>;

describe("m3a proof: approvals surface", () => {
  test("a deny reason reaches the model", async () => {
    const { root, stateDir } = makeDirs("lma-m3a-deny-");
    const provider = scripted([
      {
        proposals: [{ tool: "run_cmd", args: { command: `powershell -NoProfile -c "Set-Content -LiteralPath 'marker-yes.txt' -Value done -NoNewline"` } }],
        stopReason: "continue",
        tokensIn: 1,
        tokensOut: 1,
      },
      {
        proposals: [{ tool: "run_cmd", args: { command: `powershell -NoProfile -c "Set-Content -LiteralPath 'marker-no.txt' -Value done -NoNewline"` } }],
        stopReason: "continue",
        tokensIn: 1,
        tokensOut: 1,
      },
      { finalAnswer: "skipped it", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: () => provider, pollMs: 25 });
    const client = attach(await dial(daemon.endpoint));
    await initialize(client);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "write it" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items: Item[] = [];
      let asks = 0;
      for (;;) {
        const n = await client.notif();
        if (n.method !== "event") continue;
        const item = n.params["item"] as Item;
        if (item["turnId"] !== turnId && (item["type"] !== "ask.resolved" || "turnId" in item)) continue;
        items.push(item);
        if (item["type"] === "ask.opened") {
          asks += 1;
          if (asks === 1) {
            client.call("approvals.respond", { sessionId, askId: item["askId"], argHash: item["argHash"], decision: "once" }, 5);
          } else {
            client.call("approvals.respond", { sessionId, askId: item["askId"], argHash: item["argHash"], decision: "deny", reason: "human-says-not-now" }, 6);
          }
          expect(await client.reply()).toMatchObject({ result: { accepted: true } });
        }
        if (item["type"] === "turn.ended") break;
      }
      expect(asks).toBe(2);
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      const resolved = readRun(db, turnId)
        .filter((e) => e.kind === "ask.resolved")
        .map((e) => JSON.parse(e.payload) as { denied?: boolean });
      expect(resolved.some((p) => p.denied === true)).toBe(true);
      const bodies = provider.requests.map((r) => JSON.stringify(r.body));
      expect(bodies.length).toBeGreaterThan(2);
      expect(bodies.at(-1)).toContain("human-says-not-now");
      expect(existsSync(join(root, "marker-yes.txt"))).toBe(true);
      expect(existsSync(join(root, "marker-no.txt"))).toBe(false);
    } finally {
      client.close();
      await daemon.close();
      db.close();
    }
  });
});
