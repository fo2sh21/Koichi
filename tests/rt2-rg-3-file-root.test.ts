import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { scripted } from "../tests/scripted-provider.ts";
import { attach, dial, initialize } from "../tests/daemon-rpc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("rg-3: sessions.create accepts a regular file as projectRoot", () => {
  test("a file root is rejected at create time", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-rt-rg3-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const fileRoot = join(root, "not-a-dir.txt");
    writeFileSync(fileRoot, "hello\n");
    const db = openLog(":memory:");
    const daemon = await startDaemon({ stateDir, db, providerFactory: () => scripted([]), pollMs: 25, requireAuth: false });
    const client = attach(await dial(daemon.endpoint));
    await initialize(client);
    try {
      client.call("sessions.create", { projectRoot: fileRoot, mode: "build" }, 10);
      const res = await client.reply();
      expect("error" in res).toBe(true);
      if (!("error" in res)) {
        const sessionId = (res["result"] as { session: { sessionId: string } }).session.sessionId;
        client.call("files.read", { sessionId, path: "not-a-dir.txt" }, 11);
        const read = await client.reply();
        expect("error" in read).toBe(true);
      }
    } finally {
      client.close();
      await daemon.close();
      db.close();
    }
  });
});
