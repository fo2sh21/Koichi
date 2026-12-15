import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { runRewind } from "../src/daemon/sessions/commands.ts";
import type { SessionAllow } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import type { GrantRecord } from "../src/gateway/grants.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Db = ReturnType<typeof openLog>;

function answer(db: Db, runId: string, askId: string) {
  appendEvent(db, runId, "approval.answered", { askId, decision: "session", provenance: {} }, { actor: "user" });
}

function allow(askId: string): SessionAllow {
  return { askId, clientId: null, kind: null, channel: "pipe", human: true };
}

function grant(key: string): GrantRecord {
  return { scope: "run", tool: "run_cmd", grantKey: key, taint: false, registryVersion: "1" };
}

describe("a rewind never carries authority from the abandoned branch", () => {
  test("allows, grants and the carried envelope granted after the cut are dropped; earlier ones stay", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-rw-auth-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    writeFileSync(join(root, "a.txt"), "v0");
    const db = openLog(":memory:");
    try {
      startRun(db, "ses");
      for (const [n, runId] of [[1, "t1"], [2, "t2"]] as const) {
        startRun(db, runId);
        appendEvent(db, "ses", "session.turn_started", { runId, turn: n }, { actor: "kernel" });
        db.exec(`INSERT OR IGNORE INTO proj_session_runs(run_id, turn_run_id, turn) VALUES ('ses', '${runId}', ${n})`);
        if (n === 1) {
          answer(db, "t1", "ask-before");
          appendEvent(db, "t1", "plan.amendment_approved", { updatedEnvelope: { allowedTools: ["run_cmd"] } }, { actor: "user" });
        }
      }
      const c = createCheckpoint(db, "t2", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
      const abs = join(root, "a.txt");
      const out = await writeFileTool.run({ path: "a.txt", content: "v1" }, { projectRoot: root, abs, stateDir });
      appendEvent(
        db,
        "t2",
        "tool.result",
        {
          tool: "write_file",
          ok: true,
          effectClass: "file_write",
          reversibility: "reversible",
          targetHash: hashCanonicalPath(abs),
          targetManifestRef: writeManifest(stateDir, { abs }),
          output: { ...(out as Record<string, unknown>), postSha256: sha256Hex(readFileSync(abs)) },
        },
        { actor: "tool" },
      );
      answer(db, "t2", "ask-after");
      const g1 = grant("before");
      const g2 = grant("after");
      const session = {
        turn: null,
        projectRoot: root,
        sessionId: "ses",
        sessionAllows: new Map([
          ["hash-before", allow("ask-before")],
          ["hash-after", allow("ask-after")],
        ]),
        sessionGrants: [g1, g2],
        grantAsks: new Map([
          [g1, "ask-before"],
          [g2, "ask-after"],
        ]),
        envelopeRun: "t1" as string | undefined,
      };
      const deps = { catalog: defaultCatalog(), db, sessions: { get: () => session, runIds: () => ["ses", "t1", "t2"] }, stateDir } as unknown as SessionDeps;
      await runRewind(deps, "ses", String(c.checkpointId));
      expect(readFileSync(abs, "utf8")).toBe("v0");
      expect([...session.sessionAllows.keys()]).toEqual(["hash-before"]);
      expect(session.sessionGrants).toEqual([g1]);
      expect(session.envelopeRun).toBe("t1");

      appendEvent(db, "ses", "session.rewound", { checkpointId: 0, runId: "t1", cutSeq: -1, restoredPaths: [] }, { actor: "kernel" });
      const { dropAuthorityOffPath } = await import("../src/daemon/sessions/rewind-authority.ts");
      dropAuthorityOffPath(db, "ses", session);
      expect(session.sessionAllows.size).toBe(0);
      expect(session.sessionGrants).toEqual([]);
      expect(session.envelopeRun).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
