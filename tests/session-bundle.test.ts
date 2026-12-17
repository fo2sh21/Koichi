import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { auditRun, runCli } from "../src/runtime/cli.ts";
import { storeDbBlob } from "../src/core/db-blobs.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { recordGrant } from "../src/gateway/grants.ts";
import { runRewind } from "../src/daemon/sessions/rewind-command.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { identityRemap, rewriteValue } from "../src/runtime/bundle/rewrite.ts";
import { readZip, writeZip } from "../src/runtime/bundle/zip.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0xff, 0xfe, 0x80]);
const SECRET = [["sk", "ant", "api03"].join("-"), "Q7".repeat(45)].join("-");

async function seed() {
  const base = mkdtempSync(join(tmpdir(), "lma-bundle-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  writeFileSync(join(root, "a.txt"), "v0");
  writeFileSync(join(root, ".env"), `ANTHROPIC_API_KEY=${SECRET}\n`);
  const dbPath = join(base, "harness.db");
  const db = openLog(dbPath);
  const sessions = new SessionStore(db);
  const sid = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
  sessions.setMode(sid, "auto");
  const t1 = sessions.beginTurn(sid).runId;
  startRun(db, t1);
  const c0 = createCheckpoint(db, t1, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir }).checkpointId;
  appendTranscript(db, t1, [{ source: "user", item: { kind: "user_text", text: `make a.txt say v1, key ${SECRET}` } }]);
  const abs = join(root, "a.txt");
  const out = await writeFileTool.run({ path: "a.txt", content: "v1" }, { projectRoot: root, abs, stateDir });
  appendEvent(
    db,
    t1,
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
  const c1 = createCheckpoint(db, t1, { registry: defaultRegistry(), label: "after-write", projectRoot: root, stateDir }).checkpointId;
  recordGrant(db, sid, { scope: "project", tool: "run_cmd", grantKey: "run_cmd:*", taint: false, registryVersion: "r1" }, "user");
  const png = storeDbBlob(db, PNG, { allowBinary: true });
  appendTranscript(db, t1, [{ source: "user", item: { kind: "attachment", name: "x.png", media: "image", mime: "image/png", bytes: PNG.length, blobRef: png } }]);
  appendEvent(
    db,
    t1,
    "approval.reviewed",
    { askId: "a1", sessionId: sid, callHash: "call-1", category: "shell", verdict: "allow", reason: "ok", reviewerModel: "m" },
    { actor: "kernel" },
  );
  const seq = (db.query("SELECT MAX(seq) AS m FROM events WHERE run_id = ?").get(t1) as { m: number }).m + 1;
  db.query("INSERT INTO events (run_id, seq, actor, kind, payload) VALUES (?, ?, 'model', 'model.turn', ?)").run(t1, seq, JSON.stringify({ text: `leak ${SECRET}` }));
  appendEvent(db, t1, "run.completed", {}, { actor: "kernel" });
  await runRewind({ catalog: defaultCatalog(), db, sessions, stateDir } as unknown as SessionDeps, sid, String(c0));
  db.close();
  return { base, root, stateDir, dbPath, sid, c0, c1, png };
}

function target(base: string, populate = false) {
  const dir = join(base, "other");
  mkdirSync(join(dir, "state"), { recursive: true });
  mkdirSync(join(dir, "proj"));
  const t = { stateDir: join(dir, "state"), dbPath: join(dir, "harness.db"), root: join(dir, "proj") };
  if (populate) {
    const busy = join(dir, "busy");
    mkdirSync(busy);
    writeFileSync(join(busy, "z.txt"), "z");
    const db = openLog(t.dbPath);
    const sessions = new SessionStore(db);
    const sid = sessions.create({ projectRoot: busy, mode: "build" }).sessionId;
    const run = sessions.beginTurn(sid).runId;
    startRun(db, run);
    for (const label of ["one", "two", "three"]) createCheckpoint(db, run, { registry: defaultRegistry(), label, projectRoot: busy, stateDir: t.stateDir });
    db.close();
  }
  return t;
}

async function exportBundle(s: Awaited<ReturnType<typeof seed>>): Promise<string> {
  const file = join(s.base, "s.koichi.zip");
  await runCli(["session", "export", s.sid, "--bundle", file, "--db", s.dbPath, "--state-dir", s.stateDir]);
  return file;
}

describe("session bundle", () => {
  test("round-trips into a busy database under a new root with ids remapped, and writes nothing into the project", async () => {
    const s = await seed();
    const file = await exportBundle(s);
    const raw = readFileSync(file);
    expect(raw.includes(Buffer.from(SECRET))).toBe(false);
    expect(raw.includes(Buffer.from("ANTHROPIC_API_KEY"))).toBe(false);
    expect([...readZip(raw, 16).keys()].sort()).toEqual(["bundle.json", "dbblobs.json", "manifests.json", "objects.bin", "session.json"]);

    const t = target(s.base, true);
    const res = (await runCli(["session", "import", file, "--project-root", t.root, "--db", t.dbPath, "--state-dir", t.stateDir])).output as {
      sessionId: string;
      projectRoot: string;
      checkpoints: { from: number; to: number }[];
      grantsRevoked: number;
    };
    expect(res.sessionId).toBe(s.sid);
    expect(res.projectRoot).toBe(realpathSync(t.root));
    expect(res.grantsRevoked).toBe(1);
    expect(readdirSync(t.root)).toEqual([]);
    expect(res.checkpoints.every((c) => c.from !== c.to)).toBe(true);
    const map = new Map(res.checkpoints.map((c) => [c.from, c.to]));

    type Ck = { label: string; tree_ref: string | null; trigger: string | null; kind: string; seq: number; run_id: string };
    const q = "SELECT c.label, c.tree_ref, c.trigger, e.kind, e.seq, e.run_id FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.id = ?";
    const src = openLog(s.dbPath);
    const before = new Map(res.checkpoints.map((c) => [c.from, src.query(q).get(c.from) as Ck]));
    src.close();
    const db = openLog(t.dbPath);
    try {
      for (const [from, to] of map) {
        const a = before.get(from)!;
        const b = db.query(q).get(to) as Ck;
        const pre = /^PRE_RESTORE_(\d+)$/.exec(a.label);
        expect(b).toEqual({ ...a, label: pre ? `PRE_RESTORE_${map.get(Number(pre[1]))}` : a.label });
      }
      expect(before.get(s.c0)!.label).toBe("PRE_TURN");
      expect([...before.values()].some((c) => c.label === `PRE_RESTORE_${s.c0}`)).toBe(true);
      const rewound = db.query("SELECT payload FROM events WHERE run_id = ? AND kind = 'session.rewound'").get(s.sid) as { payload: string };
      expect(JSON.parse(rewound.payload).checkpointId).toBe(map.get(s.c0));

      const sessions = new SessionStore(db);
      expect(sessions.get(s.sid)!.mode).toBe("build");
      for (const runId of sessions.runIds(s.sid)) expect(verifyProjections(db, runId).ok).toBe(true);
      const srcDb = openLog(s.dbPath);
      try {
        for (const runId of sessions.runIds(s.sid)) {
          const want = auditRun(srcDb, runId, s.stateDir, defaultRegistry());
          const got = auditRun(db, runId, t.stateDir, defaultRegistry());
          expect({ runId, ok: got.ok }).toEqual({ runId, ok: want.ok });
        }
      } finally {
        srcDb.close();
      }
      const live = db.query("SELECT COUNT(*) AS n FROM proj_grants WHERE kind = 'grant' AND revoked = 0").get() as { n: number };
      expect(live.n).toBe(0);
      const review = db
        .query("SELECT payload FROM events WHERE kind = 'approval.reviewed' AND json_extract(payload, '$.callHash') = 'call-1' ORDER BY id DESC LIMIT 1")
        .get() as { payload: string };
      expect(JSON.parse(review.payload).verdict).toBe("ask");
      const png = db.query("SELECT bytes FROM blob_store WHERE hash = ?").get(s.png) as { bytes: Uint8Array };
      expect(Buffer.from(png.bytes).equals(PNG)).toBe(true);

      const diff = await runCli(["checkpoint", "diff", String(map.get(s.c0)), String(map.get(s.c1)), "--db", t.dbPath, "--state-dir", t.stateDir, "--project-root", t.root]);
      expect(JSON.stringify(diff.output)).toContain("a.txt");

      await runRewind({ catalog: defaultCatalog(), db, sessions, stateDir: t.stateDir } as unknown as SessionDeps, s.sid, String(map.get(s.c1)), { mode: "files", force: true, humanApprovalId: "owner" });
      expect(readFileSync(join(t.root, "a.txt"), "utf8")).toBe("v1");
      expect(readdirSync(t.root)).toEqual(["a.txt"]);
    } finally {
      db.close();
    }
    expect(readFileSync(join(s.root, "a.txt"), "utf8")).toBe("v0");

    await expect(runCli(["session", "import", file, "--db", t.dbPath, "--state-dir", t.stateDir])).rejects.toThrow(/imported before/);
  }, 60_000);

  test("ids inside tool args and output are data, not links", () => {
    const r = identityRemap(new Set([5]), new Set([7]));
    const out = rewriteValue({ checkpointId: 7, args: { eventId: 999 }, output: { checkpointId: 123 } }, { ...r, eventDelta: 10, ckptDelta: 100 });
    expect(out).toEqual({ checkpointId: 107, args: { eventId: 999 }, output: { checkpointId: 123 } });
    expect(r.dangling).toEqual([]);
  });

  test("import verifies every hash before writing anything", async () => {
    const s = await seed();
    const file = await exportBundle(s);
    const entries = readZip(readFileSync(file), 16);
    const tamper = async (name: string, fn: (b: Buffer) => Buffer, re: RegExp) => {
      const copy = new Map(entries);
      copy.set(name, fn(Buffer.from(copy.get(name)!)));
      const bad = join(s.base, `bad-${name}`);
      writeFileSync(bad, writeZip([...copy].map(([n, data]) => ({ name: n, data }))));
      const t = target(mkdtempSync(join(s.base, "t-")));
      await expect(runCli(["session", "import", bad, "--db", t.dbPath, "--state-dir", t.stateDir])).rejects.toThrow(re);
      expect(readdirSync(t.stateDir)).toEqual([]);
    };
    await tamper("objects.bin", (b) => {
      b[0] = b[0]! ^ 1;
      return b;
    }, /hash mismatch for objects\.bin/);
    await tamper("bundle.json", (b) => {
      const m = JSON.parse(b.toString("utf8")) as { files: Record<string, string>; objects: [string, string, number, number][] };
      m.objects[0]![0] = "0".repeat(64);
      return Buffer.from(JSON.stringify(m));
    }, /hash mismatch for object 0{64}/);
    await tamper("session.json", (b) => Buffer.concat([b, Buffer.from(" ")]), /hash mismatch for session\.json/);
  }, 60_000);

  test("a zip-slip entry rejects the whole bundle before anything is written", async () => {
    const s = await seed();
    const file = await exportBundle(s);
    const entries = [...readZip(readFileSync(file), 16)].map(([name, data]) => ({ name, data }));
    for (const name of ["../evil.txt", "..\\evil.txt", "/abs/evil.txt"]) {
      const bad = join(s.base, "slip.koichi.zip");
      writeFileSync(bad, writeZip([...entries, { name, data: Buffer.from("x") }]));
      const t = target(mkdtempSync(join(s.base, "t-")));
      await expect(runCli(["session", "import", bad, "--db", t.dbPath, "--state-dir", t.stateDir])).rejects.toThrow(/unexpected bundle entry/);
      expect(readdirSync(t.stateDir)).toEqual([]);
      expect(readdirSync(join(t.stateDir, ".."))).not.toContain("evil.txt");
    }
  }, 60_000);

  test("export refuses a session with a turn still running", async () => {
    const s = await seed();
    const db = openLog(s.dbPath);
    const runId = new SessionStore(db).beginTurn(s.sid).runId;
    startRun(db, runId);
    setRunStatus(db, runId, "paused", "kernel");
    db.close();
    await expect(exportBundle(s)).rejects.toThrow(/still running \(paused\)/);
  }, 60_000);
});
