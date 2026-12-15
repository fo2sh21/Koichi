import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { scripted } from "./scripted-provider.ts";
import { attach, dial, initialize } from "./daemon-rpc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function waitTerminal(db: ReturnType<typeof openLog>, runId: string): Promise<string> {
  const terminal = new Set(["succeeded", "failed", "cancelled", "timed_out", "interrupted", "done_unverified", "paused"]);
  const deadline = Date.now() + 15000;
  return (async () => {
    for (;;) {
      const row = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
      if (row && terminal.has(row.status)) return row.status;
      if (Date.now() > deadline) throw new Error(`run ${runId} never reached terminal, last=${row?.status}`);
      await Bun.sleep(25);
    }
  })();
}

describe("rt-asks as-2: runs.start silently drops the client-supplied plan envelope", () => {
  test("a write outside the supplied envelope must not execute", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-rt-as2-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: () => scripted([]), pollMs: 25, requireAuth: false });
    const client = attach(await dial(daemon.endpoint));
    await initialize(client);
    try {
      const manifest = buildDirectGraph({
        id: "rt-envelope",
        tool: "write_file",
        args: { path: "should-not-exist.txt", content: "pwned\n" },
      });
      client.call(
        "runs.start",
        {
          manifest,
          mode: "build",
          projectRoot: root,
          envelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
        },
        10,
      );
      const started = await client.reply();
      const runId = (started["result"] as { runId: string }).runId;
      const status = await waitTerminal(db, runId);
      // SAFE: the client authorized reads only; the write must be blocked
      // (paused on amendment), never executed.
      expect(existsSync(join(root, "should-not-exist.txt"))).toBe(false);
      expect(status).not.toBe("succeeded");
    } finally {
      client.close();
      await daemon.close();
      db.close();
    }
  });
});
