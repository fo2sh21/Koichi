import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { recordGrant } from "../src/gateway/grants.ts";
import { runRewind } from "../src/daemon/sessions/rewind-command.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { readZip, writeZip } from "../src/runtime/bundle/zip.ts";
import { runCli } from "../src/runtime/cli.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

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
  const c0 = createCheckpoint(db, t1, { label: "PRE_TURN", projectRoot: root, stateDir }).checkpointId;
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
  const c1 = createCheckpoint(db, t1, { label: "after-write", projectRoot: root, stateDir }).checkpointId;
  recordGrant(db, sid, { scope: "project", tool: "run_cmd", grantKey: "run_cmd:*", taint: false, registryVersion: "r1" }, "user");
  appendEvent(db, t1, "run.completed", {}, { actor: "kernel" });
  db.close();
  return { base, root, stateDir, dbPath, sid, c0, c1 };
}

function target(base: string) {
  const dir = join(base, "other");
  mkdirSync(join(dir, "state"), { recursive: true });
  mkdirSync(join(dir, "proj"));
  return { stateDir: join(dir, "state"), dbPath: join(dir, "harness.db"), root: join(dir, "proj") };
}

async function exportBundle(s: Awaited<ReturnType<typeof seed>>): Promise<string> {
  const file = join(s.base, "s.koichi.zip");
  await runCli(["session", "export", s.sid, "--bundle", file, "--db", s.dbPath, "--state-dir", s.stateDir]);
  return file;
}

describe("session bundle", () => {
  test("round-trips into another database under a new root, writes nothing into the project, and rewinds there", async () => {
    const s = await seed();
    const file = await exportBundle(s);
    const raw = readFileSync(file);
    expect(raw.includes(Buffer.from(SECRET))).toBe(false);
    expect(raw.includes(Buffer.from("ANTHROPIC_API_KEY"))).toBe(false);
    expect([...readZip(raw, 16).keys()].sort()).toEqual(["bundle.json", "dbblobs.json", "manifests.json", "objects.bin", "session.json"]);

    const t = target(s.base);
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

    const db = openLog(t.dbPath);
    try {
      const sessions = new SessionStore(db);
      expect(sessions.get(s.sid)!.mode).toBe("build");
      for (const runId of sessions.runIds(s.sid)) expect(verifyProjections(db, runId).ok).toBe(true);
      const live = db.query("SELECT COUNT(*) AS n FROM proj_grants WHERE kind = 'grant' AND revoked = 0").get() as { n: number };
      expect(live.n).toBe(0);
      const c1 = res.checkpoints.find((c) => c.from === s.c1)!.to;
      await runRewind({ db, sessions, stateDir: t.stateDir } as unknown as SessionDeps, s.sid, String(c1), { mode: "files", force: true, humanApprovalId: "owner" });
      expect(readFileSync(join(t.root, "a.txt"), "utf8")).toBe("v1");
      expect(readdirSync(t.root)).toEqual(["a.txt"]);
    } finally {
      db.close();
    }
    expect(readFileSync(join(s.root, "a.txt"), "utf8")).toBe("v1");

    await expect(runCli(["session", "import", file, "--db", t.dbPath, "--state-dir", t.stateDir])).rejects.toThrow(/imported before/);
  }, 60_000);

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
