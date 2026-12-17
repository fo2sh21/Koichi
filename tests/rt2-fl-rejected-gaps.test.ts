import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { argHash } from "../src/gateway/grants.ts";
import { scripted } from "../tests/scripted-provider.ts";
import { attach, createSession, dial, initialize } from "../tests/daemon-rpc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(prefix: string): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function eventsOf(db: ReturnType<typeof openLog>, kind: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const runIds = db.query("select distinct run_id as runId from events").all() as Array<{ runId: string }>;
  for (const { runId } of runIds) {
    for (const e of readRun(db, runId)) if (e.kind === kind) out.push(JSON.parse(e.payload) as Record<string, unknown>);
  }
  return out;
}

describe("fl-rejected-gaps: every rejected answer is logged", () => {
  test("a project decision on a live ask is logged as approval.rejected", async () => {
    const { root, stateDir } = scratch("lma-fl-rej-project-");
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: () => scripted([]), pollMs: 25 });
    const client = attach(await dial(daemon.endpoint));
    await initialize(client);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("files.write", { sessionId, path: ".github/workflows/ci.yml", content: "jobs: {}\n" }, 12);
      const askId = ((await client.reply())["error"] as { data?: { askId?: string } } | undefined)?.data?.askId;
      expect(typeof askId).toBe("string");
      client.call("approvals.respond", { sessionId, askId, argHash: argHash("write_file", { path: ".github/workflows/ci.yml", content: "jobs: {}\n" }), decision: "project" }, 13);
      const reply = await client.reply();
      expect(reply).toHaveProperty("error");
      const rejected = eventsOf(db, "approval.rejected").filter((r) => r["askId"] === askId);
      expect(rejected.length).toBeGreaterThanOrEqual(1);
    } finally {
      client.close();
      await daemon.close();
      db.close();
    }
  });

  test("rapid-fire stale answers cannot grow the log without bound", async () => {
    const { root, stateDir } = scratch("lma-fl-rej-flood-");
    writeFileSync(join(root, "f.txt"), "x");
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: () => scripted([]), pollMs: 25 });
    const client = attach(await dial(daemon.endpoint));
    await initialize(client);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      const N = 200;
      for (let i = 0; i < N; i++) {
        client.call("approvals.respond", { sessionId, askId: `ask_missing_${i}`, argHash: "0".repeat(64), decision: "once" }, 100 + i);
        const reply = (await client.reply()) as { result?: { outcome?: string }; error?: { code?: number } };
        expect(reply.result?.outcome === "stale" || reply.error?.code === -32007).toBe(true);
      }
      const rejected = eventsOf(db, "approval.rejected");
      expect(rejected.length).toBeLessThanOrEqual(50);
    } finally {
      client.close();
      await daemon.close();
      db.close();
    }
  });
});
