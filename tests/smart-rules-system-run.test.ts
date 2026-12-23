import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { attach, createSession, dial, initialize } from "./daemon-rpc.ts";
import { scripted } from "./scripted-provider.ts";

const base = mkdtempSync(join(tmpdir(), "system-run-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

// Changes nothing: no process has this id, and --help only prints.
const command = process.platform === "win32" ? "taskkill /PID 999999999" : "pkill --help";

async function runTwice(mode: string) {
  const root = join(base, mode, "proj");
  const stateDir = join(base, mode, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  const provider = scripted((step) =>
    step < 2
      ? { proposals: [{ tool: "run_cmd", args: { command } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
      : { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
  );
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: () => provider, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  try {
    await initialize(client);
    const sessionId = await createSession(client, 2, root, mode);
    client.call("sessions.subscribe", { sessionId }, 3);
    await client.reply();
    client.call("prompt", { sessionId, text: "go" }, 4);
    const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
    let asks = 0;
    for (;;) {
      const n = await client.notif();
      const item = (n.params["item"] ?? {}) as Record<string, unknown>;
      if (n.method !== "event" || item["turnId"] !== turnId) continue;
      if (item["type"] === "ask.opened") {
        asks++;
        if (asks > 1) continue;
        client.call("approvals.respond", { sessionId, askId: item["askId"], argHash: item["argHash"], decision: "session" }, 5);
        expect(await client.reply()).toMatchObject({ result: { accepted: true } });
      }
      if (item["type"] === "turn.ended") {
        const kinds = (db.query("SELECT kind FROM events").all() as { kind: string }[]).map((r) => r.kind);
        const answers = (db.query("SELECT payload FROM events WHERE kind = 'approval.answered'").all() as { payload: string }[]).map((r) => r.payload);
        return { asks, reused: answers.filter((p) => p.includes("session-allow")).length, kinds };
      }
    }
  } finally {
    client.close();
    await daemon.close();
    db.close();
  }
}

test("build asks for a system command and one yes covers the repeat", async () => {
  const run = await runTwice("build");
  expect(run).toMatchObject({ asks: 2, reused: 1 });
  expect(run.kinds).not.toContain("tool.denied");
  expect(run.kinds.filter((k) => k === "tool.result")).toHaveLength(2);
}, 20000);

test("auto runs a system command without asking", async () => {
  const run = await runTwice("auto");
  expect(run).toMatchObject({ asks: 0 });
  expect(run.kinds).not.toContain("tool.denied");
  expect(run.kinds.filter((k) => k === "tool.result")).toHaveLength(2);
}, 20000);
