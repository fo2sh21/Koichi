import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { runRewind, type RewindReport } from "../src/daemon/sessions/rewind-command.ts";
import { rewindList } from "../src/daemon/sessions/checkpoint-methods.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";

const dirs: string[] = [];
async function cleanup() {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}

function setup() {
  const base = mkdtempSync(join(tmpdir(), "rt3-prompt-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  writeFileSync(join(root, "a.txt"), "v0");
  return { root, stateDir };
}

describe("m5 rt3 #187: rewind.apply report.prompt must match rewind.list scrubbing", () => {
  test("long abandoned prompt is capped like the list path", async () => {
    const { root, stateDir } = setup();
    const db = openLog(":memory:");
    try {
      const sessions = new SessionStore(db);
      const src = sessions.create({ projectRoot: root, mode: "build", title: "S" });
      const t1 = sessions.beginTurn(src.sessionId).runId;
      startRun(db, t1);
      appendTranscript(db, t1, [{ source: "user", item: { kind: "user_text", text: "first" } }]);
      const c = createCheckpoint(db, t1, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
      const t2 = sessions.beginTurn(src.sessionId).runId;
      startRun(db, t2);
      appendTranscript(db, t2, [{ source: "user", item: { kind: "user_text", text: "second " + "x".repeat(5000) } }]);
      const deps = { catalog: defaultCatalog(), db, sessions, stateDir } as unknown as SessionDeps;
      const report: RewindReport = {};
      await runRewind(deps, src.sessionId, String(c.checkpointId), { mode: "conversation", report });
      const listed = rewindList(deps, { sessionId: src.sessionId });
      const listedPrompt = (listed.branches!.at(-1) as { prompt?: string }).prompt ?? "";
      expect(listedPrompt.length).toBeLessThanOrEqual(4000);
      expect((report.prompt ?? "").length).toBeLessThanOrEqual(4000);
    } finally {
      db.close();
      await cleanup();
    }
  });

  test("raw transcript bytes (as a bundle import stores them) are scrubbed like the list path", async () => {
    const { root, stateDir } = setup();
    // Built from parts so the literal secret value never appears in source.
    const secret = ["sk", "live"].join("-") + "_" + ["ABCDEF", "123456", "7890"].join("");
    const db = openLog(":memory:");
    try {
      const sessions = new SessionStore(db);
      const src = sessions.create({ projectRoot: root, mode: "build", title: "S" });
      const t1 = sessions.beginTurn(src.sessionId).runId;
      startRun(db, t1);
      appendTranscript(db, t1, [{ source: "user", item: { kind: "user_text", text: "first" } }]);
      const c = createCheckpoint(db, t1, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
      const t2 = sessions.beginTurn(src.sessionId).runId;
      startRun(db, t2);
      const raw = Buffer.from(JSON.stringify({ kind: "user_text", text: `rotate ${secret} now` }), "utf8");
      const ref = sha256Hex(raw);
      db.query("INSERT OR IGNORE INTO blob_store (hash, bytes) VALUES (?, ?)").run(ref, raw);
      appendEvent(
        db,
        t2,
        "transcript.append",
        { items: [{ idx: 0, role: "user", itemKind: "user_text", source: "user", blobRef: ref }] },
        { actor: "kernel" },
      );
      const deps = { catalog: defaultCatalog(), db, sessions, stateDir } as unknown as SessionDeps;
      const report: RewindReport = {};
      await runRewind(deps, src.sessionId, String(c.checkpointId), { mode: "conversation", report });
      const listed = rewindList(deps, { sessionId: src.sessionId });
      const listedPrompt = (listed.branches!.at(-1) as { prompt?: string }).prompt ?? "";
      expect(listedPrompt).not.toContain(secret);
      expect(report.prompt ?? "").not.toContain(secret);
    } finally {
      db.close();
      await cleanup();
    }
  });
});
