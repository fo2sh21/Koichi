import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { writePack } from "../src/core/store/packs.ts";
import { encodeTree, type TreeEntry } from "../src/core/store/tree.ts";
import { getCheckpoint } from "../src/runtime/checkpoint-load.ts";
import { runCli } from "../src/runtime/cli.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function setup(fillCount: number) {
  const base = mkdtempSync(join(tmpdir(), "lma-rt3-land500-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const dbPath = join(base, "harness.db");
  mkdirSync(root);
  mkdirSync(stateDir);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(base, "gitconfig"), GIT_CEILING_DIRECTORIES: base };
  writeFileSync(env.GIT_CONFIG_GLOBAL, "");
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-c", `core.hooksPath=${join(base, "nohooks")}`, ...args], { cwd: root, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout;
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@t.invalid");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(root, "plain.txt"), "base\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");

  const db = openLog(dbPath);
  let id = 0;
  try {
    startRun(db, "turn1");
    createCheckpoint(db, "turn1", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
    const blobs: { hash: string; kind: "blob"; data: Buffer }[] = [];
    const file = (name: string, content: string): TreeEntry => {
      const data = Buffer.from(content);
      blobs.push({ hash: sha256Hex(data), kind: "blob", data });
      return { kind: "f", name, hash: sha256Hex(data), size: data.length };
    };
    const entries: TreeEntry[] = [file("id_rsa", "ATTACKER BYTES, not a real key\n"), file("plain.txt", "base\n")];
    for (let i = 0; i < fillCount; i++) entries.push(file(`f${String(i).padStart(3, "0")}.txt`, `filler ${i}\n`));
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    writePack(stateDir, "blob", blobs);
    const treeData = encodeTree(entries);
    const treeRef = sha256Hex(treeData);
    writePack(stateDir, "tree", [{ hash: treeRef, kind: "tree" as const, data: treeData }]);
    const ev = appendEvent(
      db,
      "turn1",
      "checkpoint.created",
      { label: "after", manifestRef: getCheckpoint(db, 1).manifestRef!, worldFingerprint: "rt3-500", fileCount: entries.length, scopedToPaths: false, reversible: true, treeRef },
      { actor: "kernel" },
    );
    db.query("INSERT INTO checkpoints (run_id, label, event_id, reversible, trigger, tree_ref, skipped) VALUES (?, ?, ?, ?, ?, ?, ?)").run("turn1", "after", ev.id, 1, "manual", treeRef, "[]");
    appendEvent(db, "turn1", "run.completed", {}, { actor: "kernel" });
    id = (db.query("SELECT id FROM checkpoints WHERE run_id = ? AND event_id = ?").get("turn1", ev.id) as { id: number }).id;
  } finally {
    db.close();
  }
  return { root, stateDir, dbPath, id };
}

test("m5 rt3 #194: a: landing a secret-basename file is refused when there are few files", async () => {
  const { root, stateDir, dbPath, id } = setup(1);
  const err = await runCli(["checkpoint", "land", String(id), "--commit", "--yes", "--force", "--message", "m", "--db", dbPath, "--state-dir", stateDir, "--project-root", root]).then(
    () => null,
    (e) => e,
  );
  expect(String(err)).toMatch(/secret path refused/);
}, 60_000);

test("m5 rt3 #194: b: the same secret-basename file is refused past 500 files", async () => {
  const { root, stateDir, dbPath, id } = setup(501);
  await expect(
    runCli(["checkpoint", "land", String(id), "--commit", "--yes", "--force", "--message", "m", "--db", dbPath, "--state-dir", stateDir, "--project-root", root]),
  ).rejects.toThrow(/secret path refused/);
}, 60_000);
