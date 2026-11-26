import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { scripted } from "../tests/scripted-provider.ts";
import { attach, createSession, dial, initialize } from "../tests/daemon-rpc.ts";

// Rule: every payload written to the log store must be scrubbed (doc 37 proof
// §§16-25). files.list scrubs entry names before write (files-read.ts:142),
// but files.complete returns raw readdir names (:177-194) — a filename
// containing a loaded secret is persisted to the log verbatim.
describe("sc-5: files.complete leaks secrets hidden in filenames", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {}
    }
  });

  test("completion candidates containing a loaded secret are redacted", async () => {
    const secret = "sc5-filename-secret-mno345pqr";
    registerLoadedSecret(secret);
    const base = mkdtempSync(join(tmpdir(), "lma-sc5-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, `note-${secret}.txt`), "hello");
    const daemon = await startDaemon({
      requireAuth: false,
      stateDir,
      db: openLog(":memory:"),
      providerFactory: () => scripted([]),
      pollMs: 25,
    });
    try {
      const client = attach(await dial(daemon.endpoint));
      await initialize(client);
      const sessionId = await createSession(client, 2, root, "build");
      client.call("files.complete", { sessionId, prefix: "note-" }, 3);
      const res = await client.reply();
      const completions = (res["result"] as { completions?: string[] }).completions ?? [];
      expect(completions.length).toBeGreaterThan(0);
      expect(completions.join("\n")).not.toContain(secret);
      client.close();
    } finally {
      await daemon.close();
    }
  });
});
