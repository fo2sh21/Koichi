import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha256Hex, readBlob } from "../../src/core/state-dir.ts";
import { listTreeFiles } from "../../src/core/store/diff.ts";
import { loadRepos, prepareRepo } from "../graph/repos.ts";
import { loadTaskDir, taskDirFor, type GraphTask } from "../graph/tasks.ts";
import { createWorkspace } from "../graph/workspace.ts";
import { lockReplayPath } from "./replay-lock.ts";

export interface ReplayWorkspace {
  dir: string;
  unlock: () => void;
  junctions: string[];
  task: GraphTask;
  restored: number;
  removed: number;
}

const GRAPH_DIR = join(import.meta.dir, "..", "graph");

export function removeWorkspace(ws: Pick<ReplayWorkspace, "dir" | "junctions" | "unlock">): void {
  for (const j of ws.junctions) {
    try {
      unlinkSync(j);
    } catch {}
  }
  try {
    clearDir(ws.dir, TEARDOWN_WAIT_MS);
  } catch (e) {
    // Windows can hold a dead child's handles for a long time; the next build retries the removal instead of losing this run.
    console.error(`replay teardown deferred: ${(e as Error).message}`);
  }
  ws.unlock();
}

const TEARDOWN_WAIT_MS = 15_000;
const BUILD_WAIT_MS = 300_000;
const MOVE_WAIT_MS = 30_000;
const BUSY = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EACCES", "EFAULT"]);

// Bun ignores rmSync's maxRetries and throws EBUSY at once, so a child still exiting used to fail every later rep of the fork.
export function clearDir(dir: string, waitMs: number, rm: (d: string) => void = (d) => rmSync(d, { recursive: true, force: true }), sleep: (ms: number) => void = Bun.sleepSync): void {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      rm(dir);
      return;
    } catch (e) {
      if (!BUSY.has((e as NodeJS.ErrnoException).code ?? "") || Date.now() >= deadline) throw e;
      sleep(1000);
    }
  }
}

export function moveIntoPlace(src: string, dest: string, rename: (s: string, d: string) => void = renameSync, sleep: (ms: number) => void = Bun.sleepSync): void {
  const deadline = Date.now() + MOVE_WAIT_MS;
  for (;;) {
    try {
      rename(src, dest);
      return;
    } catch (e) {
      if (!BUSY.has((e as NodeJS.ErrnoException).code ?? "") || existsSync(dest) || Date.now() >= deadline) {
        try {
          clearDir(src, TEARDOWN_WAIT_MS, undefined, sleep);
        } catch {}
        throw e;
      }
      sleep(1000);
    }
  }
}

// The recorded transcript names the original workspace path in cwd args, so the replay must sit at that exact path.
export async function buildReplayWorkspace(repo: string, taskId: string, recordedDir: string, stateDir: string, treeRef: string, baseTreeRef: string): Promise<ReplayWorkspace> {
  mkdirSync(dirname(recordedDir), { recursive: true });
  const unlock = await lockReplayPath(recordedDir);
  try {
    return { ...(await restoreInto(repo, taskId, recordedDir, stateDir, treeRef, baseTreeRef)), unlock };
  } catch (e) {
    unlock();
    throw e;
  }
}

async function restoreInto(repo: string, taskId: string, recordedDir: string, stateDir: string, treeRef: string, baseTreeRef: string): Promise<Omit<ReplayWorkspace, "unlock">> {
  if (existsSync(recordedDir)) clearDir(recordedDir, BUILD_WAIT_MS);
  if (existsSync(recordedDir)) throw new Error(`replay path already exists: ${recordedDir}`);
  const taskDir = taskDirFor(GRAPH_DIR, { repo, id: taskId });
  const task = loadTaskDir(taskDir);
  const cfg = loadRepos(GRAPH_DIR)[repo];
  const base = await prepareRepo(repo, { graphDir: GRAPH_DIR });
  const commit = task.commit ?? base.commit;
  if (!commit) throw new Error(`no commit for ${repo}/${taskId}`);
  const made = await createWorkspace(taskId, 0, { baseDir: base.dir, commit, shared: cfg?.shared ?? [], taskDir, wsSetup: cfg?.wsSetup ?? [] });
  for (const j of made.junctions) unlinkSync(j);
  mkdirSync(dirname(recordedDir), { recursive: true });
  moveIntoPlace(made.dir, recordedDir);
  const junctions = made.junctions.map((j) => join(recordedDir, j.slice(made.dir.length)));
  for (let i = 0; i < junctions.length; i++) {
    const target = join(base.dir, made.junctions[i]!.slice(made.dir.length));
    symlinkSync(target, junctions[i]!, "junction");
  }
  const files = listTreeFiles(stateDir, treeRef);
  const inTree = new Set(files.map((f) => f.rel));
  let restored = 0;
  for (const f of files) {
    const abs = join(recordedDir, f.rel);
    if (existsSync(abs) && sha256Hex(readFileSync(abs)) === f.hash) continue;
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, readBlob(stateDir, f.hash));
    restored++;
  }
  // Checkpoints skip some tracked files, so only files the run itself deleted since its first checkpoint are removed.
  let removed = 0;
  for (const f of listTreeFiles(stateDir, baseTreeRef)) {
    if (inTree.has(f.rel)) continue;
    rmSync(join(recordedDir, f.rel), { force: true });
    removed++;
  }
  const bad = files.filter((f) => sha256Hex(readFileSync(join(recordedDir, f.rel))) !== f.hash);
  if (bad.length > 0) throw new Error(`restore mismatch on ${bad.length} files, e.g. ${bad[0]!.rel}`);
  return { dir: recordedDir, junctions, task, restored, removed };
}
