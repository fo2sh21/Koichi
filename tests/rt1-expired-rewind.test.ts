import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { runRewind } from "../src/daemon/sessions/rewind-command.ts";
import { rewindList } from "../src/daemon/sessions/checkpoint-methods.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { timelineItems } from "../packages/tui/src/rewind-flow.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const user = (text: string) => ({ source: "user" as const, item: { kind: "user_text" as const, text } });
const assistant = (text: string) => ({
  source: "model" as const,
  item: { kind: "assistant" as const, text, reasoning: [], toolCalls: [] },
});

function seed(): { deps: SessionDeps; sessionId: string; checkpointId: number } {
  const base = mkdtempSync(join(tmpdir(), "lma-rt1-expired-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  writeFileSync(join(root, "a.txt"), "v0");
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const deps = { catalog: defaultCatalog(), db, sessions, stateDir } as unknown as SessionDeps;
  const sessionId = sessions.create({ projectRoot: root, mode: "build", title: "S" }).sessionId;
  const t1 = sessions.beginTurn(sessionId).runId;
  startRun(db, t1);
  appendTranscript(db, t1, [user("hello")]);
  const checkpointId = createCheckpoint(db, t1, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir }).checkpointId;
  appendTranscript(db, t1, [assistant("hi")]);
  appendEvent(db, t1, "run.completed", {}, { actor: "kernel" });
  db.query("UPDATE checkpoints SET expired_at = ? WHERE id = ?").run(new Date().toISOString(), checkpointId);
  return { deps, sessionId, checkpointId };
}

describe("expired checkpoints and rewind", () => {
  test("rewind.list marks expired checkpoints and the picker disables them", () => {
    const { deps, sessionId, checkpointId } = seed();
    const list = rewindList(deps, { sessionId });
    const row = list.checkpoints.find((c) => c.checkpointId === String(checkpointId));
    expect(row?.expired).toBe(true);
    const item = timelineItems(list, "rewind").find((i) => i.value === String(checkpointId));
    expect(item?.disabled).toBe(true);
    deps.db.close();
  });

  for (const mode of ["conversation", "both", "files"] as const) {
    test(`${mode} rewind refuses an expired checkpoint`, async () => {
      const { deps, sessionId, checkpointId } = seed();
      await expect(runRewind(deps, sessionId, String(checkpointId), { mode })).rejects.toThrow(/expired/);
      const rewound = deps.db.query("SELECT id FROM events WHERE run_id = ? AND kind = 'session.rewound'").get(sessionId);
      expect(rewound).toBeNull();
      deps.db.close();
    });
  }
});
