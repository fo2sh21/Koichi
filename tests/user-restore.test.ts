import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { describe, expect, test, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { listJournals } from "../src/core/store/restore-journal.ts";
import { restoreSessionToCheckpoint } from "../src/core/store/user-restore.ts";
import { HONESTY_SENTENCE } from "../src/core/irreversible-flags.ts";
import { runRewind } from "../src/daemon/sessions/commands.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string) {
  const base = mkdtempSync(join(tmpdir(), `b4-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

type Db = ReturnType<typeof openLog>;

function linkTurns(db: Db, sessionId: string, turnIds: string[]) {
  for (let i = 0; i < turnIds.length; i++) {
    db.exec(
      `INSERT INTO proj_session_runs(run_id, turn_run_id, turn) VALUES ('${sessionId}', '${turnIds[i]}', ${i + 1})`,
    );
  }
}

function stubDeps(db: Db, root: string, stateDir: string, sessionId: string, runIds: string[]) {
  return {
    db,
    sessions: {
      get: () => ({ turn: null, projectRoot: root, sessionId }),
      runIds: () => runIds,
    },
    stateDir,
    catalog: defaultCatalog(),
  } as unknown as SessionDeps;
}

async function loggedWrite(db: Db, runId: string, root: string, stateDir: string, rel: string, content: string) {
  const abs = join(root, rel);
  const out = (await writeFileTool.run({ path: rel, content }, { projectRoot: root, abs, stateDir })) as Record<
    string,
    unknown
  >;
  appendEvent(
    db,
    runId,
    "tool.result",
    {
      tool: "write_file",
      ok: true,
      effectClass: "file_write",
      reversibility: "reversible",
      targetHash: hashCanonicalPath(abs),
      targetManifestRef: writeManifest(stateDir, { abs }),
      output: out,
    },
    { actor: "tool" },
  );
}

function targetTree(db: Db, checkpointId: number): string {
  const row = db.query("SELECT tree_ref FROM checkpoints WHERE id = ?").get(checkpointId) as { tree_ref: string };
  return row.tree_ref;
}

describe("b4 journaled user restore", () => {
  test("3-turn rewind restores the exact tree with one journal id, one PRE_RESTORE, no journal file", async () => {
    const { root, stateDir } = scratch("exact");
    const db = openLog(":memory:");
    try {
      startRun(db, "ses");
      startRun(db, "t1");
      startRun(db, "t2");
      startRun(db, "t3");
      linkTurns(db, "ses", ["t1", "t2", "t3"]);
      writeFileSync(join(root, "a.txt"), "v0");
      writeFileSync(join(root, "b.txt"), "v0");
      const c0 = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      await loggedWrite(db, "t2", root, stateDir, "a.txt", "v1");
      await loggedWrite(db, "t3", root, stateDir, "b.txt", "v2");
      await loggedWrite(db, "t3", root, stateDir, "c.txt", "new");
      const deps = stubDeps(db, root, stateDir, "ses", ["ses", "t1", "t2", "t3"]);
      const out = await runRewind(deps, "ses", String(c0.checkpointId));
      expect(out).toBe(`Rewound to checkpoint ${c0.checkpointId}: restored 3 file(s).`);
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("v0");
      expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("v0");
      expect(() => readFileSync(join(root, "c.txt"))).toThrow();
      const nowTree = snapshotWorkspace({ rootReal: root, stateDir, noCache: true }).treeRef;
      expect(nowTree).toBe(targetTree(db, c0.checkpointId));
      expect(listJournals(stateDir)).toEqual([]);
      const pres = db.query("SELECT id FROM checkpoints WHERE label LIKE 'PRE_RESTORE_%'").all() as { id: number }[];
      expect(pres.length).toBe(1);
      const rbRows = db.query("SELECT run_id, payload FROM events WHERE kind = 'rollback.completed'").all() as {
        run_id: string;
        payload: string;
      }[];
      expect(rbRows.map((r) => r.run_id).sort()).toEqual(["t1", "t2", "t3"]);
      const jids = new Set(rbRows.map((r) => (JSON.parse(r.payload) as { journalId?: string }).journalId));
      expect(jids.size).toBe(1);
      const jid = [...jids][0]!;
      expect(typeof jid).toBe("string");
      const prePayload = JSON.parse(
        (readRun(db, "t1").find((e) => e.kind === "checkpoint.created" && e.payload.includes("PRE_RESTORE"))!.payload) as string,
      ) as { journalId?: string; preRestoreFor?: number };
      expect(prePayload.journalId).toBe(jid);
      expect(prePayload.preRestoreFor).toBe(c0.checkpointId);
      const rewound = readRun(db, "ses").find((e) => e.kind === "session.rewound")!;
      expect((JSON.parse(rewound.payload) as { journalId?: string }).journalId).toBe(jid);
    } finally {
      db.close();
    }
  });

  test("undo works by rewinding to the PRE_RESTORE checkpoint", async () => {
    const { root, stateDir } = scratch("undo");
    const db = openLog(":memory:");
    try {
      startRun(db, "ses");
      startRun(db, "t1");
      startRun(db, "t2");
      linkTurns(db, "ses", ["t1", "t2"]);
      writeFileSync(join(root, "a.txt"), "v0");
      const c0 = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      await loggedWrite(db, "t2", root, stateDir, "a.txt", "v1");
      const deps = stubDeps(db, root, stateDir, "ses", ["ses", "t1", "t2"]);
      await runRewind(deps, "ses", String(c0.checkpointId));
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("v0");
      const preId = (
        db.query("SELECT id FROM checkpoints WHERE label = ?").get(`PRE_RESTORE_${c0.checkpointId}`) as { id: number }
      ).id;
      const out = await runRewind(deps, "ses", String(preId));
      expect(out).toBe(`Rewound to checkpoint ${preId}: restored 1 file(s).`);
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("v1");
    } finally {
      db.close();
    }
  });

  test("external edit blocks naming files and the saved checkpoint, force with approval restores", async () => {
    const { root, stateDir } = scratch("ext");
    const db = openLog(":memory:");
    try {
      startRun(db, "ses");
      startRun(db, "t1");
      linkTurns(db, "ses", ["t1"]);
      writeFileSync(join(root, "a.txt"), "v0");
      const c0 = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      await loggedWrite(db, "t1", root, stateDir, "a.txt", "v1");
      writeFileSync(join(root, "a.txt"), "evil-external");
      const deps = stubDeps(db, root, stateDir, "ses", ["ses", "t1"]);
      const err = await runRewind(deps, "ses", String(c0.checkpointId)).then(
        () => null,
        (e: unknown) => e as { message: string; code: number },
      );
      expect(err).not.toBeNull();
      expect(err!.code).toBe(ERROR_CODES.invalid_state);
      expect(err!.message.startsWith("Rewind blocked: ")).toBe(true);
      expect(err!.message.includes("Files restored before the block stay restored")).toBe(false);
      expect(err!.message).toContain("a.txt");
      const saved = db.query("SELECT id FROM checkpoints WHERE label = 'EXTERNAL_USER_EDIT' ORDER BY id DESC LIMIT 1").get() as {
        id: number;
      };
      expect(err!.message).toContain(`saved as checkpoint ${saved.id}`);
      expect(readRun(db, "t1").some((e) => e.kind === "rollback.blocked")).toBe(true);
      const out = await runRewind(deps, "ses", String(c0.checkpointId), { force: true, humanApprovalId: "h1" });
      expect(out).toBe(`Rewound to checkpoint ${c0.checkpointId}: restored 1 file(s).`);
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("v0");
    } finally {
      db.close();
    }
  });

  test("irreversible effects are listed, unconfirmed effects block the rewind", async () => {
    const { root, stateDir } = scratch("blocks");
    const db = openLog(":memory:");
    try {
      startRun(db, "ses");
      startRun(db, "t1");
      linkTurns(db, "ses", ["t1"]);
      writeFileSync(join(root, "a.txt"), "v0");
      const c0 = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      await loggedWrite(db, "t1", root, stateDir, "a.txt", "v1");
      const abs = join(root, "a.txt");
      appendEvent(
        db,
        "t1",
        "tool.result",
        {
          tool: "write_file",
          ok: true,
          effectClass: "persistent_effect",
          reversibility: "irreversible",
          targetHash: hashCanonicalPath(abs),
          targetManifestRef: writeManifest(stateDir, { abs }),
          output: { abs, postSha256: sha256Hex(readFileSync(abs)) },
        },
        { actor: "tool" },
      );
      const res = await restoreSessionToCheckpoint(db, "ses", c0.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(res).not.toBeNull();
      expect(res!.ok).toBe(true);
      expect(res!.flags!.some((f) => f.kind === "irreversible")).toBe(true);
      expect(res!.honesty).toBe(HONESTY_SENTENCE);
      expect(readRun(db, "t1").some((e) => e.kind === "rollback.blocked")).toBe(false);

      const db2 = openLog(":memory:");
      try {
        startRun(db2, "ses");
        startRun(db2, "t1");
        linkTurns(db2, "ses", ["t1"]);
        writeFileSync(join(root, "b.txt"), "v0");
        const c1 = createCheckpoint(db2, "t1", { registry: defaultRegistry(), label: "c1", projectRoot: root, stateDir });
        appendEvent(db2, "t1", "unconfirmed_effect", { tool: "write_file", reason: "ask-timeout" }, { actor: "kernel" });
        const res2 = await restoreSessionToCheckpoint(db2, "ses", c1.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
        expect(res2!.ok).toBe(false);
        expect(res2!.reason).toContain("unconfirmed_effect");
      } finally {
        db2.close();
      }
    } finally {
      db.close();
    }
  });

  test("secret paths land in notRestored and keep their bytes", async () => {
    const { root, stateDir } = scratch("secret");
    const db = openLog(":memory:");
    try {
      startRun(db, "ses");
      startRun(db, "t1");
      linkTurns(db, "ses", ["t1"]);
      writeFileSync(join(root, "a.txt"), "v0");
      const c0 = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      const secretAbs = join(root, "keys.env");
      const secretContent = ["API_KEY=", "sk", "-proj", "1234567890abcdef\n"].join("");
      writeFileSync(secretAbs, secretContent);
      appendEvent(
        db,
        "t1",
        "tool.result",
        {
          tool: "write_file",
          ok: true,
          effectClass: "file_write",
          reversibility: "reversible",
          targetHash: hashCanonicalPath(secretAbs),
          targetManifestRef: writeManifest(stateDir, { abs: secretAbs }),
          output: { abs: secretAbs, postSha256: sha256Hex(Buffer.from(secretContent)) },
        },
        { actor: "tool" },
      );
      const deps = stubDeps(db, root, stateDir, "ses", ["ses", "t1"]);
      const out = await runRewind(deps, "ses", String(c0.checkpointId));
      expect(out).toContain(`Rewound to checkpoint ${c0.checkpointId}: restored 0 file(s).`);
      expect(out).toContain("Not restored: keys.env");
      expect(readFileSync(secretAbs, "utf8")).toBe(secretContent);
    } finally {
      db.close();
    }
  });

  test("compensations run after files apply and carry the journal id", async () => {
    const { root, stateDir } = scratch("comp");
    const db = openLog(":memory:");
    try {
      startRun(db, "ses");
      startRun(db, "t1");
      linkTurns(db, "ses", ["t1"]);
      writeFileSync(join(root, "a.txt"), "v0");
      const c0 = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      await loggedWrite(db, "t1", root, stateDir, "a.txt", "v1");
      const compAbs = join(root, "a.txt");
      const manifestRef = writeManifest(stateDir, { nodes: [{ id: "n1", compensate: { description: "test comp" } }] });
      appendEvent(db, "t1", "subgraph.emitted", { manifestRef }, { actor: "kernel" });
      appendEvent(
        db,
        "t1",
        "tool.result",
        {
          tool: "write_file",
          ok: true,
          effectClass: "file_write",
          reversibility: "compensable",
          nodeId: "n1",
          targetHash: hashCanonicalPath(compAbs),
          targetManifestRef: writeManifest(stateDir, { abs: compAbs }),
          output: { abs: compAbs, postSha256: sha256Hex(readFileSync(compAbs)) },
        },
        { actor: "tool" },
      );
      const receipt = join(root, "comp-receipt.txt");
      const res = await restoreSessionToCheckpoint(db, "ses", c0.checkpointId, { registry: defaultRegistry(),
        projectRoot: root,
        stateDir,
        nodeCompensators: new Map([
          [
            "n1",
            () => {
              writeFileSync(receipt, "compensated");
            },
          ],
        ]),
      });
      expect(res).not.toBeNull();
      expect(res!.ok).toBe(true);
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("v0");
      expect(readFileSync(receipt, "utf8")).toBe("compensated");
      expect(res!.compensationLines!.length).toBe(1);
      expect(res!.compensationLines![0]).toContain("write_file");
      const succeeded = readRun(db, "t1").filter((e) => e.kind === "compensation.succeeded");
      expect(succeeded.length).toBe(1);
      expect((JSON.parse(succeeded[0]!.payload) as { journalId?: string }).journalId).toBe(res!.journalId);
      expect(readdirSync(stateDir).includes("journals") ? listJournals(stateDir) : []).toEqual([]);
    } finally {
      db.close();
    }
  });
  test("a failing compensation is reported but the restore still completes and is logged", async () => {
    const { root, stateDir } = scratch("compfail");
    const db = openLog(":memory:");
    try {
      startRun(db, "ses");
      startRun(db, "t1");
      linkTurns(db, "ses", ["t1"]);
      writeFileSync(join(root, "a.txt"), "v0");
      const c0 = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      await loggedWrite(db, "t1", root, stateDir, "a.txt", "v1");
      const compAbs = join(root, "a.txt");
      const manifestRef = writeManifest(stateDir, { nodes: [{ id: "n1", compensate: { description: "test comp" } }] });
      appendEvent(db, "t1", "subgraph.emitted", { manifestRef }, { actor: "kernel" });
      appendEvent(
        db,
        "t1",
        "tool.result",
        {
          tool: "write_file",
          ok: true,
          effectClass: "file_write",
          reversibility: "compensable",
          nodeId: "n1",
          targetHash: hashCanonicalPath(compAbs),
          output: { abs: compAbs, postSha256: sha256Hex(readFileSync(compAbs)) },
        },
        { actor: "tool" },
      );
      const res = await restoreSessionToCheckpoint(db, "ses", c0.checkpointId, { registry: defaultRegistry(),
        projectRoot: root,
        stateDir,
        nodeCompensators: new Map([
          [
            "n1",
            () => {
              throw new Error("remote refused");
            },
          ],
        ]),
      });
      expect(res!.ok).toBe(true);
      expect(readFileSync(compAbs, "utf8")).toBe("v0");
      expect(res!.compensationLines!.join(" ")).toContain("remote refused");
      const events = readRun(db, "t1");
      const unconfirmed = events.filter((e) => e.kind === "unconfirmed_effect");
      expect(unconfirmed.length).toBe(1);
      expect((JSON.parse(unconfirmed[0]!.payload) as { journalId?: string }).journalId).toBe(res!.journalId);
      const completed = events.filter((e) => e.kind === "rollback.completed");
      expect(completed.length).toBe(1);
      expect((JSON.parse(completed[0]!.payload) as { journalId?: string }).journalId).toBe(res!.journalId);
      expect(listJournals(stateDir)).toEqual([]);
    } finally {
      db.close();
    }
  });
  test("an unsafe path found mid-apply abandons cleanly: blocked, journal gone, nothing written outside", async () => {
    const { base, root, stateDir } = scratch("pathswap");
    const db = openLog(":memory:");
    try {
      startRun(db, "ses");
      startRun(db, "t1");
      linkTurns(db, "ses", ["t1"]);
      writeFileSync(join(root, "a.txt"), "a0");
      const c0 = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      await loggedWrite(db, "t1", root, stateDir, "a.txt", "a1");
      mkdirSync(join(root, "sub"), { recursive: true });
      await loggedWrite(db, "t1", root, stateDir, "sub/new.txt", "n1");
      const outside = join(base, "outside");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "new.txt"), "outside bytes");
      const res = await restoreSessionToCheckpoint(db, "ses", c0.checkpointId, { registry: defaultRegistry(),
        projectRoot: root,
        stateDir,
        crashAt: (step, i) => {
          if (step !== "before-op" || i !== 0) return;
          rmSync(join(root, "sub"), { recursive: true, force: true });
          symlinkSync(outside, join(root, "sub"), "junction");
        },
      });
      expect(res!.ok).toBe(false);
      expect(res!.reason).toContain("unsafe restore path");
      expect(readFileSync(join(outside, "new.txt"), "utf8")).toBe("outside bytes");
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("a1");
      expect(listJournals(stateDir)).toEqual([]);
      expect(readRun(db, "t1").filter((e) => e.kind === "restore.abandoned").length).toBe(1);
      expect(readRun(db, "t1").filter((e) => e.kind === "rollback.completed").length).toBe(0);
    } finally {
      db.close();
    }
  });
});
