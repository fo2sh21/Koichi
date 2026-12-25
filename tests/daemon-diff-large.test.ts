import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { parseNameStatus } from "../src/daemon/diff-parse.ts";
import { diffTurnSource } from "../src/daemon/diff-turn.ts";
import { createDispatcher } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { DiffGetResult } from "../src/protocol/files.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "diff-large-")));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const stateDir = join(base, "state");
  mkdirSync(repo);
  mkdirSync(stateDir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init");
  git("config", "user.name", "Test User");
  git("config", "user.email", "test@example.com");
  const db = openLog(":memory:");
  cleanups.push(() => db.close());
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions });
  cleanups.push(() => fanout.close());
  const dispatcher = createDispatcher({ sessions, fanout, daemonVersion: "0.0.0", capabilities: [], db, stateDir, catalog: defaultCatalog() });
  const ctx: ConnectionContext = {
    connectionId: "c1",
    closed: false,
    client: { clientId: "cli-1", name: "t", kind: "human", scopes: ["read", "operate"], projects: [] },
    channel: "pipe",
    bufferedBytes: () => 0,
    sendNotification: () => {},
    close: () => {},
  };
  const sessionId = sessions.create({ projectRoot: repo, mode: "build" }).sessionId;
  const diff = async (source: string) => DiffGetResult.parse(await dispatcher.handle("diff.get", { sessionId, source }, ctx)).files;
  return { git, diff, put: (name: string, text: string) => writeFileSync(join(repo, name), text, "utf8") };
}

test("a diff over the size cap still lists every changed file", async () => {
  const { git, diff, put } = setup();
  for (const f of ["a.txt", "big.txt", "gone.txt", "z.txt"]) put(f, `old ${f}\n`);
  git("add", ".");
  git("commit", "-m", "init");
  put("a.txt", "new\n");
  put("big.txt", "a".repeat(9 * 1024 * 1024));
  put("z.txt", "new\n");
  git("rm", "-q", "gone.txt");
  const files = await diff("all");
  expect(files.map((f) => [f.path, f.status, f.tooLarge === true])).toEqual([
    ["a.txt", "modified", false],
    ["big.txt", "modified", true],
    ["gone.txt", "deleted", true],
    ["z.txt", "modified", true],
  ]);
  expect(files[0]!.hunks).toHaveLength(1);
}, 20_000);

test("name lists give renames both paths and ignore a cut last entry", () => {
  const files = parseNameStatus("R100\0old name.txt\0new name.txt\0D\0x\0M\0half-a-na");
  expect(files.map((f) => [f.path, f.status, f.oldPath])).toEqual([
    ["new name.txt", "renamed", "old name.txt"],
    ["x", "deleted", undefined],
  ]);
});

test("a turn's changes list files that grew too large to read", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "diff-turn-large-")));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  writeFileSync(join(root, "grew.txt"), "small");
  const db = openLog(":memory:");
  cleanups.push(() => db.close());
  startRun(db, "t1");
  createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
  startRun(db, "ses");
  db.exec("INSERT INTO proj_session_runs(run_id, turn_run_id, turn) VALUES ('ses', 't1', 1)");
  writeFileSync(join(root, "grew.txt"), "x".repeat(1_100_000));
  writeFileSync(join(root, "new.txt"), "x".repeat(1_100_000));
  const files = diffTurnSource(root, { catalog: defaultCatalog(), db, stateDir } as unknown as SessionDeps, "ses", undefined, {
    readBoundedTextBuffer: () => null,
    isSafeRepoRelPath: () => true,
  });
  expect(files.map((f) => [f.path, f.status, f.tooLarge === true])).toEqual([
    ["grew.txt", "modified", true],
    ["new.txt", "added", true],
  ]);
});
