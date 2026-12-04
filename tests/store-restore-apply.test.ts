import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/core/state-dir.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { planRestore } from "../src/core/store/restore-plan.ts";
import { isCaseInsensitiveRoot } from "../src/core/store/restore-paths.ts";
import {
  listJournals,
  newJournalId,
  writeJournal,
  type RestoreJournal,
} from "../src/core/store/restore-journal.ts";
import {
  applyJournal,
  preflightOps,
  RestoreConflictError,
  RestoreLockedError,
} from "../src/core/store/restore-apply.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): { base: string; root: string; state: string } {
  const base = mkdtempSync(join(tmpdir(), `lma-restoreapply-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(state, { recursive: true });
  return { base, root, state };
}

function snap(root: string, state: string): string {
  return snapshotWorkspace({ rootReal: root, stateDir: state, noCache: true }).treeRef;
}

function makeJournal(
  root: string,
  nowTree: string,
  targetTree: string,
  stateDir: string,
  caseInsensitive: boolean,
): RestoreJournal {
  const plan = planRestore(stateDir, nowTree, targetTree, { caseInsensitive });
  return {
    v: 1,
    id: newJournalId(),
    runId: ["run", Date.now().toString(36), Math.floor(Math.random() * 1e6).toString(36)].join("-"),
    rootReal: root,
    caseInsensitive,
    preRestoreTree: nowTree,
    targetTree,
    ops: plan.ops,
    state: "prepared",
    createdAtMs: Date.now(),
  };
}

describe("store restore apply", () => {
  test("happy path with writes deletes nested folders and folder-file swaps", () => {
    const { root, state } = scratch("happy");
    const writeNow = (): void => {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "keep.txt"), "keep");
      writeFileSync(join(root, "change.txt"), "before");
      writeFileSync(join(root, "gone.txt"), "gone");
      mkdirSync(join(root, "emptied"), { recursive: true });
      writeFileSync(join(root, "emptied", "old.txt"), "old");
      mkdirSync(join(root, "dirAsFile"), { recursive: true });
      writeFileSync(join(root, "dirAsFile", "x.txt"), "x");
      writeFileSync(join(root, "fileAsDir"), "flat");
    };
    const writeTarget = (): void => {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "keep.txt"), "keep");
      writeFileSync(join(root, "change.txt"), "after");
      writeFileSync(join(root, "dirAsFile"), "now a file");
      mkdirSync(join(root, "fileAsDir"), { recursive: true });
      writeFileSync(join(root, "fileAsDir", "y.txt"), "y");
      mkdirSync(join(root, "newdir", "deep"), { recursive: true });
      writeFileSync(join(root, "newdir", "deep", "n.txt"), "new");
    };
    writeNow();
    const nowTree = snap(root, state);
    writeTarget();
    const targetTree = snap(root, state);
    writeNow();
    const j = makeJournal(root, nowTree, targetTree, state, false);
    expect(j.ops.length).toBeGreaterThan(0);
    preflightOps(state, j.ops);
    writeJournal(state, j);
    applyJournal(state, j);
    expect(snap(root, state)).toBe(targetTree);
    expect(existsSync(join(root, "emptied"))).toBe(false);
    expect(existsSync(root)).toBe(true);
    expect(listJournals(state).find((x) => x.id === j.id)?.state).toBe("applied");
  });

  test("case-only rename ends with exactly the new name", () => {
    const { root, state } = scratch("case");
    if (!isCaseInsensitiveRoot(root)) return;
    writeFileSync(join(root, "a.txt"), "case bytes");
    const nowTree = snap(root, state);
    rmSync(join(root, "a.txt"));
    writeFileSync(join(root, "A.txt"), "case bytes");
    const targetTree = snap(root, state);
    rmSync(join(root, "A.txt"));
    writeFileSync(join(root, "a.txt"), "case bytes");
    const j = makeJournal(root, nowTree, targetTree, state, true);
    expect(j.ops.length).toBe(1);
    expect(j.ops[0]).toMatchObject({ kind: "rename", from: "a.txt", path: "A.txt" });
    expect(j.ops[0]?.kind === "rename" && j.ops[0].before === j.ops[0].after).toBe(true);
    preflightOps(state, j.ops);
    writeJournal(state, j);
    applyJournal(state, j);
    expect(readdirSync(root)).toEqual(["A.txt"]);
    expect(readFileSync(join(root, "A.txt"), "utf8")).toBe("case bytes");
    expect(snap(root, state)).toBe(targetTree);
  });

  test("a user edit after planning conflicts and undoes earlier ops", () => {
    const { root, state } = scratch("conflict");
    writeFileSync(join(root, "f1.txt"), "v1");
    writeFileSync(join(root, "f2.txt"), "v2");
    const nowTree = snap(root, state);
    writeFileSync(join(root, "f1.txt"), "v1b");
    writeFileSync(join(root, "f2.txt"), "v2b");
    const targetTree = snap(root, state);
    writeFileSync(join(root, "f1.txt"), "v1");
    writeFileSync(join(root, "f2.txt"), "v2");
    const j = makeJournal(root, nowTree, targetTree, state, false);
    expect(j.ops.map((o) => (o.kind === "rename" ? o.path : o.path))).toEqual(["f1.txt", "f2.txt"]);
    preflightOps(state, j.ops);
    writeJournal(state, j);
    writeFileSync(join(root, "f2.txt"), "user bytes");
    let err: unknown = null;
    try {
      applyJournal(state, j);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RestoreConflictError);
    expect((err as RestoreConflictError).paths).toContain("f2.txt");
    expect(readFileSync(join(root, "f2.txt"), "utf8")).toBe("user bytes");
    expect(readFileSync(join(root, "f1.txt"), "utf8")).toBe("v1");
    writeFileSync(join(root, "f2.txt"), "v2");
    expect(snap(root, state)).toBe(nowTree);
  });

  test("a link swapped into a parent aborts before writing outside", () => {
    const { base, root, state } = scratch("junction");
    writeFileSync(join(root, "a.txt"), "a0");
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "sub", "keep.txt"), "k0");
    const nowTree = snap(root, state);
    writeFileSync(join(root, "a.txt"), "a1");
    writeFileSync(join(root, "sub", "new.txt"), "n1");
    const targetTree = snap(root, state);
    writeFileSync(join(root, "a.txt"), "a0");
    rmSync(join(root, "sub", "new.txt"));
    const j = makeJournal(root, nowTree, targetTree, state, false);
    expect(j.ops.length).toBe(2);
    preflightOps(state, j.ops);
    writeJournal(state, j);
    const outside = join(base, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "marker.txt"), "marker");
    rmSync(join(root, "sub"), { recursive: true, force: true });
    symlinkSync(outside, join(root, "sub"), "junction");
    let err: unknown = null;
    try {
      applyJournal(state, j);
    } catch (e) {
      err = e;
    }
    expect(err).not.toBeNull();
    expect(err instanceof RestoreConflictError).toBe(false);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("a0");
    expect(readdirSync(outside).sort()).toEqual(["marker.txt"]);
    expect(lstatSync(join(root, "sub")).isSymbolicLink()).toBe(true);
  });

  test("a rename failing twice with EBUSY still applies", () => {
    const { root, state } = scratch("retry-ok");
    writeFileSync(join(root, "f1.txt"), "v1");
    writeFileSync(join(root, "f2.txt"), "v2");
    const nowTree = snap(root, state);
    writeFileSync(join(root, "f1.txt"), "v1b");
    writeFileSync(join(root, "f2.txt"), "v2b");
    const targetTree = snap(root, state);
    writeFileSync(join(root, "f1.txt"), "v1");
    writeFileSync(join(root, "f2.txt"), "v2");
    const j = makeJournal(root, nowTree, targetTree, state, false);
    preflightOps(state, j.ops);
    writeJournal(state, j);
    let calls = 0;
    const flaky = ((...args: Parameters<typeof renameSync>): ReturnType<typeof renameSync> => {
      calls++;
      if (calls <= 2) {
        const e = new Error(`EBUSY: ${String(args[1])}`) as NodeJS.ErrnoException;
        e.code = "EBUSY";
        throw e;
      }
      return renameSync(...args);
    }) as typeof renameSync;
    applyJournal(state, j, { fsOps: { rename: flaky } });
    expect(calls).toBeGreaterThan(2);
    expect(snap(root, state)).toBe(targetTree);
  });

  test("a rename failing every time locks and restores the disk", () => {
    const { root, state } = scratch("retry-fail");
    writeFileSync(join(root, "a.txt"), "a0");
    writeFileSync(join(root, "b.txt"), "b0");
    const nowTree = snap(root, state);
    writeFileSync(join(root, "a.txt"), "a1");
    writeFileSync(join(root, "b.txt"), "b1");
    const targetTree = snap(root, state);
    writeFileSync(join(root, "a.txt"), "a0");
    writeFileSync(join(root, "b.txt"), "b0");
    const j = makeJournal(root, nowTree, targetTree, state, false);
    preflightOps(state, j.ops);
    writeJournal(state, j);
    const deny = ((...args: Parameters<typeof renameSync>): ReturnType<typeof renameSync> => {
      if (String(args[1]).endsWith("b.txt")) {
        const e = new Error(`EBUSY: ${String(args[1])}`) as NodeJS.ErrnoException;
        e.code = "EBUSY";
        throw e;
      }
      return renameSync(...args);
    }) as typeof renameSync;
    let err: unknown = null;
    try {
      applyJournal(state, j, { fsOps: { rename: deny }, retry: { attempts: 3, baseMs: 1 } });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RestoreLockedError);
    expect((err as RestoreLockedError).path).toContain("b.txt");
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("a0");
    expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("b0");
    expect(snap(root, state)).toBe(nowTree);
  });

  test("preflight names a missing object", () => {
    const { root, state } = scratch("preflight");
    writeFileSync(join(root, "p.txt"), "payload one");
    const nowTree = snap(root, state);
    writeFileSync(join(root, "p.txt"), "payload two");
    const targetTree = snap(root, state);
    const plan = planRestore(state, nowTree, targetTree, { caseInsensitive: false });
    expect(plan.ops.length).toBeGreaterThan(0);
    const packsDir = join(state, "objects", "packs");
    for (const f of readdirSync(packsDir)) unlinkSync(join(packsDir, f));
    const op = plan.ops[0] as { path: string; before?: string | null; after?: string };
    const hash = op.before ?? op.after ?? "";
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    let err: unknown = null;
    try {
      preflightOps(state, plan.ops);
    } catch (e) {
      err = e;
    }
    expect(err).not.toBeNull();
    expect((err as Error).message).toContain(hash);
    expect((err as Error).message).toContain(op.path);
  });

  test("journal helpers round-trip and validate", () => {
    const { root, state } = scratch("helpers");
    writeFileSync(join(root, "h.txt"), "h");
    const nowTree = snap(root, state);
    const j = makeJournal(root, nowTree, nowTree, state, false);
    expect(j.ops).toEqual([]);
    expect(j.id).toMatch(/^[0-9a-f]{16}$/);
    expect(sha256Hex("h")).toMatch(/^[0-9a-f]{64}$/);
    writeJournal(state, j);
    expect(listJournals(state).map((x) => x.id)).toEqual([j.id]);
  });
});
