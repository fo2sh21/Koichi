import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { registerLoadedSecret } from "../src/core/scrub.ts";
import {
  appendHookChanged,
  HOOK_CHANGED_MAX_FILES,
  isJanitorFileCreated,
  parseHookChangedEvent,
  resolveHookChangedAbs,
} from "../src/core/store/hook-changes.ts";
import { SNAPSHOT_MAX_BYTES } from "../src/core/store/packs.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { diffTrees } from "../src/core/store/diff.ts";
import { writeFileSync } from "node:fs";
import { hashCanonicalPath } from "../src/tools/contracts.ts";

let base: string;
let count = 0;
const dbs: Array<ReturnType<typeof openLog>> = [];

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "hook-changes-")));
});
afterAll(() => {
  for (const db of dbs.splice(0)) db.close();
  rmSync(base, { recursive: true, force: true });
});

function setup() {
  const root = join(base, `t-${++count}`);
  const projectRoot = join(root, "project");
  const stateDir = join(root, "state");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(join(root, "log.db"));
  dbs.push(db);
  startRun(db, "r1");
  setRunStatus(db, "r1", "approved", "kernel");
  setRunStatus(db, "r1", "running", "kernel");
  return { db, projectRoot, stateDir };
}

describe("hook.changed writer and reader", () => {
  test("stores scrubbed paths in the event and unscrubbed paths in the manifest", () => {
    const { db, projectRoot, stateDir } = setup();
    const fakeKey = ["kV", "9mP4xL2qN7", "wR8"].join("");
    registerLoadedSecret(fakeKey);
    const rel = `src/${fakeKey}.ts`;
    const abs = join(projectRoot, "src", `${fakeKey}.ts`);
    const post = "a".repeat(64);

    const ev = appendHookChanged(db, "r1", {
      hook: "prettier",
      hash: "b".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      checkpointEventId: 12,
      files: [{ path: rel, postSha256: post }],
    });

    expect(ev.kind).toBe("hook.changed");
    expect(ev.actor).toBe("kernel");
    expect(ev.payload).not.toContain(fakeKey);
    expect(ev.payload).toContain("[REDACTED:VALUE]");

    const withState = parseHookChangedEvent(ev, { stateDir });
    expect(withState).not.toBeNull();
    expect(withState!.hook).toBe("prettier");
    expect(withState!.when).toBe("edit");
    expect(withState!.checkpointEventId).toBe(12);
    expect(withState!.truncated).toBe(false);
    expect(withState!.files).toEqual([
      { path: rel, absHash: hashCanonicalPath(abs), postSha256: post },
    ]);
    expect(resolveHookChangedAbs(projectRoot, withState!.files[0]!)).toBe(abs);

    const withoutState = parseHookChangedEvent(ev);
    expect(withoutState!.files[0]!.path).not.toContain(fakeKey);
    expect(withoutState!.files[0]!.absHash).toBe(hashCanonicalPath(abs));
  });

  test("marks events over 2000 files as truncated and stores large lists in manifest", () => {
    const { db, projectRoot, stateDir } = setup();
    const files = Array.from({ length: HOOK_CHANGED_MAX_FILES + 5 }, (_, i) => ({
      path: `src/nested/folder/file-with-long-name-${i}.ts`,
      postSha256: i % 2 === 0 ? "c".repeat(64) : null,
    }));

    const ev = appendHookChanged(db, "r1", {
      hook: "fmt",
      hash: "d".repeat(64),
      when: "settled",
      projectRoot,
      stateDir,
      files,
    });

    const parsed = parseHookChangedEvent(ev, { stateDir });
    expect(parsed).not.toBeNull();
    expect(parsed!.truncated).toBe(true);
    expect(parsed!.fileCount).toBe(HOOK_CHANGED_MAX_FILES + 5);
    expect(parsed!.files).toHaveLength(HOOK_CHANGED_MAX_FILES);
    expect(parsed!.files[1]!.postSha256).toBeNull();

    const missingManifest = parseHookChangedEvent(ev);
    expect(missingManifest!.truncated).toBe(true);
  });

  test("requires actor kernel and permits settled logging after run ends", () => {
    const { db, projectRoot, stateDir } = setup();
    let failed: unknown;
    try {
      appendEvent(db, "r1", "hook.changed", {}, { actor: "tool" });
    } catch (e) {
      failed = e;
    }
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toContain("kernel-authoritative");

    setRunStatus(db, "r1", "succeeded", "kernel");
    const ev = appendHookChanged(db, "r1", {
      hook: "fmt",
      hash: "e".repeat(64),
      when: "settled",
      projectRoot,
      stateDir,
      files: [{ path: "a.ts", postSha256: null }],
    });
    expect(ev.kind).toBe("hook.changed");
  });

  test("rejects escaping relative paths in resolveHookChangedAbs", () => {
    const { projectRoot } = setup();
    expect(resolveHookChangedAbs(projectRoot, { path: "../outside.ts", absHash: "x", postSha256: null })).toBeNull();
    expect(resolveHookChangedAbs(projectRoot, { path: "src/../a.ts", absHash: "x", postSha256: null })).toBeNull();
    expect(resolveHookChangedAbs(projectRoot, { path: join(projectRoot, "a.ts"), absHash: "x", postSha256: null })).toBeNull();
    expect(resolveHookChangedAbs(projectRoot, { path: "src/a.ts", absHash: "x", postSha256: null })).toBe(
      join(projectRoot, "src", "a.ts"),
    );
  });

  test("preserves created: true in inline payload and manifest", () => {
    const { db, projectRoot, stateDir } = setup();
    const files = [
      { path: "created.ts", postSha256: "a".repeat(64), created: true as const },
      { path: "existing.ts", postSha256: "b".repeat(64) },
    ];
    const ev = appendHookChanged(db, "r1", {
      hook: "fmt",
      hash: "c".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      files,
    });
    const parsedWithState = parseHookChangedEvent(ev, { stateDir })!;
    expect(parsedWithState.files[0]!.created).toBe(true);
    expect("created" in parsedWithState.files[1]!).toBe(false);

    const parsedInline = parseHookChangedEvent(ev)!;
    expect(parsedInline.files[0]!.created).toBe(true);
    expect("created" in parsedInline.files[1]!).toBe(false);
  });

  test("isJanitorFileCreated rejects skipped, capped, present, deleted, and ignore-changed cases", () => {
    const baseSnap = {
      stats: { files: 1, dirsWalked: 1, hashed: 1, newBlobs: 1, newTrees: 1, secret: 0, large: 0, ignored: 0, links: 0, unreadable: 0 },
      skipped: { large: [] as string[], secret: [] as string[] },
      unreadablePaths: [] as string[],
    };
    expect(isJanitorFileCreated({ rel: "new.ts", before: null, afterSha256: "a".repeat(64), beforeSnapshot: baseSnap, changedRels: ["new.ts"] })).toBe(true);
    expect(isJanitorFileCreated({ rel: "new.ts", before: { kind: "f" }, afterSha256: "a".repeat(64), beforeSnapshot: baseSnap, changedRels: ["new.ts"] })).toBe(false);
    expect(isJanitorFileCreated({ rel: "new.ts", before: { kind: "s" }, afterSha256: "a".repeat(64), beforeSnapshot: baseSnap, changedRels: ["new.ts"] })).toBe(false);
    expect(isJanitorFileCreated({ rel: "new.ts", before: null, afterSha256: null, beforeSnapshot: baseSnap, changedRels: ["new.ts"] })).toBe(false);
    expect(isJanitorFileCreated({ rel: "new.ts", before: null, afterSha256: "a".repeat(64), beforeSnapshot: baseSnap, changedRels: ["new.ts", ".gitignore"] })).toBe(false);
    expect(isJanitorFileCreated({ rel: "new.ts", before: null, afterSha256: "a".repeat(64), beforeSnapshot: baseSnap, changedRels: ["new.ts", ".git/info/exclude"] })).toBe(false);
    expect(
      isJanitorFileCreated({
        rel: "big.bin",
        before: null,
        afterSha256: "a".repeat(64),
        beforeSnapshot: { ...baseSnap, stats: { ...baseSnap.stats, large: 1 }, skipped: { large: ["big.bin"], secret: [] } },
        changedRels: ["big.bin"],
      }),
    ).toBe(false);
    expect(
      isJanitorFileCreated({
        rel: "new.ts",
        before: null,
        afterSha256: "a".repeat(64),
        beforeSnapshot: { ...baseSnap, stats: { ...baseSnap.stats, large: 201 }, skipped: { large: Array(200).fill("x"), secret: [] } },
        changedRels: ["new.ts"],
      }),
    ).toBe(false);
    expect(
      isJanitorFileCreated({
        rel: "k.env",
        before: null,
        afterSha256: "a".repeat(64),
        beforeSnapshot: { ...baseSnap, stats: { ...baseSnap.stats, secret: 1 }, skipped: { large: [], secret: ["k.env"] } },
        changedRels: ["k.env"],
      }),
    ).toBe(false);
    expect(
      isJanitorFileCreated({
        rel: "new.ts",
        before: null,
        afterSha256: "a".repeat(64),
        beforeSnapshot: { ...baseSnap, stats: { ...baseSnap.stats, secret: 201 }, skipped: { large: [], secret: Array(200).fill("y") } },
        changedRels: ["new.ts"],
      }),
    ).toBe(false);
    expect(
      isJanitorFileCreated({
        rel: "u.txt",
        before: null,
        afterSha256: "a".repeat(64),
        beforeSnapshot: { ...baseSnap, stats: { ...baseSnap.stats, unreadable: 1 }, unreadablePaths: ["u.txt"] },
        changedRels: ["u.txt"],
      }),
    ).toBe(false);
  });

  test("isJanitorFileCreated returns false when a janitor shrinks a too-large file or strips a fake key", () => {
    const { projectRoot, stateDir } = setup();
    const bigPath = join(projectRoot, "big.txt");
    const keyPath = join(projectRoot, "cfg.txt");
    const newPath = join(projectRoot, "brand-new.txt");
    const fakeKey = ["kZ", "9xQ4mP2nL7", "rT8wV"].join("");
    registerLoadedSecret(fakeKey);
    writeFileSync(bigPath, Buffer.alloc(SNAPSHOT_MAX_BYTES + 16, 0x61));
    writeFileSync(keyPath, `val=${fakeKey}\n`);

    const before = snapshotWorkspace({ rootReal: projectRoot, stateDir });
    expect(before.skipped.large).toContain("big.txt");
    expect(before.skipped.secret).toContain("cfg.txt");

    writeFileSync(bigPath, "shrunk\n");
    writeFileSync(keyPath, "cleaned\n");
    writeFileSync(newPath, "gen\n");

    const after = snapshotWorkspace({ rootReal: projectRoot, stateDir });
    const changes = diffTrees(stateDir, before.treeRef, after.treeRef);
    const changedRels = changes.map((c) => c.rel);
    const byRel = new Map(changes.map((c) => [c.rel, c]));

    expect(
      isJanitorFileCreated({
        rel: "big.txt",
        before: byRel.get("big.txt")!.before,
        afterSha256: byRel.get("big.txt")!.after?.hash ?? null,
        beforeSnapshot: before,
        changedRels,
      }),
    ).toBe(false);
    expect(
      isJanitorFileCreated({
        rel: "cfg.txt",
        before: byRel.get("cfg.txt")!.before,
        afterSha256: byRel.get("cfg.txt")!.after?.hash ?? null,
        beforeSnapshot: before,
        changedRels,
      }),
    ).toBe(false);
    expect(
      isJanitorFileCreated({
        rel: "brand-new.txt",
        before: byRel.get("brand-new.txt")!.before,
        afterSha256: byRel.get("brand-new.txt")!.after?.hash ?? null,
        beforeSnapshot: before,
        changedRels,
      }),
    ).toBe(true);
  });
});
