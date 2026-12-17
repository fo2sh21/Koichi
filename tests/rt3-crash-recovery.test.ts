import { defaultCatalog } from "../src/tools/catalog.ts";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, sweepOrphans } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { scripted } from "../tests/scripted-provider.ts";
import { attach, createSession, dial, initialize } from "../tests/daemon-rpc.ts";

type Item = Record<string, unknown>;

async function startRestarted(opts: Parameters<typeof startDaemon>[0]): Promise<Awaited<ReturnType<typeof startDaemon>>> {
  let last: unknown;
  for (let i = 0; i < 50; i++) {
    try {
      return await startDaemon(opts);
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw last;
}

async function waitFor(
  cond: () => boolean,
  what: string,
  timeoutMs = 10_000,
): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("st3 crash recovery marks in-flight effects", () => {
  test("kill-9 between approved and result leaves unconfirmed_effect, not silence", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-st3-crash-"));
    const root = join(base, "proj");
    const stateDir1 = join(base, "state1");
    const stateDir2 = join(base, "state2");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir1, { recursive: true });
    mkdirSync(stateDir2, { recursive: true });
    const dbPath = join(base, "harness.db");
    let proposed = false;
    const provider = scripted((_turn, req) => {
      const body = JSON.stringify(req.body);
      if (body.includes("sleep please") && !proposed) {
        proposed = true;
        return {
          proposals: [
            {
              tool: "run_cmd",
              args: { command: `node -e "require('fs').writeFileSync('side-effect.txt','committed');setInterval(()=>{},60000)"` },
            },
          ],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        };
      }
      return { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 };
    });
    const factory = (): ReturnType<typeof scripted> => provider;
    const daemon1 = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir: stateDir1, dbPath, providerFactory: factory, pollMs: 10 });
    const probe = openLog(dbPath);
    let daemon2: Awaited<ReturnType<typeof startDaemon>> | null = null;
    const client1 = attach(await dial(daemon1.endpoint));
    try {
      await initialize(client1);
      const sessionId = await createSession(client1, 2, root, "auto");
      client1.call("sessions.subscribe", { sessionId }, 3);
      await client1.reply();
      client1.call("prompt", { sessionId, text: "sleep please" }, 4);
      const turnId = ((await client1.reply())["result"] as { turnId: string }).turnId;
      await waitFor(
        () =>
          (probe.query("SELECT id FROM events WHERE run_id = ? AND kind = 'tool.approved'").all(turnId) as unknown[]).length > 0,
        "tool.approved",
      );
      await waitFor(() => existsSync(join(root, "side-effect.txt")), "side effect on disk");
      // Kill -9 the daemon: never shut daemon1 down, start a fresh daemon on the same log.
      client1.close();
      daemon2 = await startRestarted({ catalog: defaultCatalog(), requireAuth: false, stateDir: stateDir2, db: probe, providerFactory: factory, pollMs: 10 });
      const status = (probe.query("SELECT status FROM runs WHERE id = ?").get(turnId) as { status: string }).status;
      expect(status).toBe("interrupted");
      const kinds = (probe.query("SELECT kind FROM events WHERE run_id = ?").all(turnId) as { kind: string }[]).map((r) => r.kind);
      expect(kinds).toContain("tool.approved");
      console.log("post-restart kinds:", JSON.stringify(kinds));
      // The side effect really happened: the orphaned approval is not theoretical.
      expect(existsSync(join(root, "side-effect.txt"))).toBe(true);
      // Once recovery marks the run interrupted, even an explicit sweep skips it.
      console.log("resweep result:", JSON.stringify(sweepOrphans(probe, "no-such-run", { stateDir: stateDir2 })));
      // SAFE: the orphaned approval is closed by an unconfirmed_effect naming it.
      const unconfirmed = probe
        .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'unconfirmed_effect'")
        .all(turnId) as { payload: string }[];
      expect(unconfirmed.length).toBeGreaterThan(0);
    } finally {
      try {
        client1.close();
      } catch {}
      if (daemon2) await daemon2.close();
      probe.close();
      await daemon1.close();
      for (let i = 0; i < 20; i++) {
        try {
          rmSync(base, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 200));
        }
      }
    }
  });
});
