import { defaultRegistry } from "../../src/tools/registry.ts";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../../src/core/event-log.ts";
import { snapshotWorkspace } from "../../src/core/store/snapshot.ts";
import { SessionStore } from "../../src/daemon/sessions/store.ts";
import { rootRealOf } from "../../src/tools/contracts.ts";

export interface Scratch {
  base: string;
  root: string;
  stateDir: string;
  dbPath: string;
}

const made: string[] = [];

export function cleanup(): void {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

export function scratch(prefix: string): Scratch {
  const base = mkdtempSync(join(tmpdir(), `lma-torture-${prefix}-`));
  made.push(base);
  const proj = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(proj, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root: rootRealOf(proj) ?? proj, stateDir, dbPath: join(base, "harness.db") };
}

export function tree(s: Scratch): string {
  return snapshotWorkspace({ rootReal: s.root, stateDir: s.stateDir, noCache: true }).treeRef;
}

export interface Session {
  sessionId: string;
  target: number;
  targetTree: string;
  nowTree: string;
}

/** Target state is what `setup` leaves; `change` is the agent turn that a rewind undoes. */
export function seedSession(s: Scratch, setup: (root: string) => void, change: (root: string) => void): Session {
  setup(s.root);
  const db = openLog(s.dbPath);
  try {
    const sessions = new SessionStore(db);
    const sessionId = sessions.create({ projectRoot: s.root, mode: "build" }).sessionId;
    const runId = sessions.beginTurn(sessionId).runId;
    startRun(db, runId);
    const target = createCheckpoint(db, runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: s.root, stateDir: s.stateDir }).checkpointId;
    const targetTree = tree(s);
    change(s.root);
    createCheckpoint(db, runId, { registry: defaultRegistry(), label: "after-change", projectRoot: s.root, stateDir: s.stateDir });
    appendEvent(db, runId, "run.completed", {}, { actor: "kernel" });
    return { sessionId, target, targetTree, nowTree: tree(s) };
  } finally {
    db.close();
  }
}

export function write(root: string, rel: string, data: string | Buffer): void {
  const abs = join(root, ...rel.split("/"));
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, data);
}

export interface ChildSpec {
  dbPath: string;
  stateDir: string;
  root: string;
  sessionId: string;
  checkpointId: number;
  step?: string;
  index?: number;
  action?: "kill" | "pause";
  gate?: string;
}

export interface ChildRun {
  done: Promise<{ code: number | null; out: string; err: string }>;
}

export function runChild(spec: ChildSpec): ChildRun {
  const child = spawn(process.execPath, [join(import.meta.dir, "restore-child.ts"), JSON.stringify(spec)], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += String(d)));
  child.stderr.on("data", (d) => (err += String(d)));
  return { done: new Promise((res) => child.on("close", (code) => res({ code, out, err }))) };
}

export async function waitFor(path: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!existsSync(path)) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${path}`);
    await Bun.sleep(20);
  }
}
