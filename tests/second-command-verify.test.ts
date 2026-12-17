import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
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

const cmd = (command: string) => ({ proposals: [{ tool: "run_cmd", args: { command } }], stopReason: "continue" as const, tokensIn: 1, tokensOut: 1 });
const done = { finalAnswer: "done", stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 };

test("a second command after an approval does not end on the unverified-result card", async () => {
  const provider = scripted((t) => (t === 0 ? cmd(`powershell -NoProfile -c "Set-Content -LiteralPath 'm1' -Value x -NoNewline"`) : t === 1 ? cmd("git status") : done));
  const base = mkdtempSync(join(tmpdir(), "lma-second-cmd-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: () => provider, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  try {
    await initialize(client);
    const sessionId = await createSession(client, 2, root, "build");
    client.call("sessions.subscribe", { sessionId }, 3);
    await client.reply();
    client.call("prompt", { sessionId, text: "go" }, 4);
    const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
    const kinds: string[] = [];
    let id = 10;
    for (;;) {
      const msg = await client.notif();
      if (msg.method !== "event") continue;
      const item = msg.params["item"] as Record<string, unknown>;
      if (item["turnId"] !== turnId) continue;
      if (item["type"] === "ask.opened") {
        kinds.push(String(item["kind"]));
        const decision = item["kind"] === "verification" ? "deny" : "once";
        client.call("approvals.respond", { sessionId, askId: item["askId"], argHash: item["argHash"], decision }, id++);
        await client.reply();
      }
      if (item["type"] === "turn.ended") {
        expect(item["status"]).toBe("succeeded");
        break;
      }
    }
    expect(kinds).toHaveLength(1);
    expect(kinds).not.toContain("verification");
  } finally {
    client.close();
    await daemon.close();
  }
});
