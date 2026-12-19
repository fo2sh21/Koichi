import { constants, copyFileSync, linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const TRANSIENT = new Set(["EBUSY", "EPERM", "EFAULT", "EACCES", "ENOTEMPTY"]);
const LINK_BUSY = new Set(["EBUSY", "EFAULT", "EACCES"]);
const LINK_UNSUPPORTED = new Set(["EPERM", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"]);
const RELEASE_WAIT_MS = 10_000;
const RELEASE_RETRY_MS = 50;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseOwner(content: string): { pid: number } | null {
  const raw = content.trim();
  if (!raw) return null;
  const match = /^(\d+)(?:\s+\S+)?$/.exec(raw);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? { pid } : null;
}

function removeWithRetry(path: string): void {
  const deadline = Date.now() + RELEASE_WAIT_MS;
  for (;;) {
    try {
      rmSync(path, { force: true });
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (!TRANSIENT.has(code) || Date.now() >= deadline) throw e;
      Bun.sleepSync(RELEASE_RETRY_MS);
    }
  }
}

export function place(temp: string, lock: string, link = linkSync): boolean {
  try {
    link(temp, lock);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "";
    if (code === "EEXIST" || LINK_BUSY.has(code)) return false;
    if (!LINK_UNSUPPORTED.has(code)) throw e;
  }
  try {
    copyFileSync(temp, lock, constants.COPYFILE_EXCL);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

function breakStale(lock: string, content: string, id: string): void {
  const grave = `${lock}.${id}.stale`;
  try {
    renameSync(lock, grave);
  } catch {
    return;
  }
  let moved: string | null = null;
  try {
    moved = readFileSync(grave, "utf8");
  } catch {}
  if (moved === content) {
    try {
      removeWithRetry(grave);
    } catch {}
    return;
  }
  try {
    place(grave, lock);
  } catch {}
  try {
    removeWithRetry(grave);
  } catch {}
}

function tryTake(lock: string, owner: string, id: string): boolean {
  const temp = `${lock}.${process.pid}.${id}.tmp`;
  writeFileSync(temp, owner);
  let taken = false;
  try {
    taken = place(temp, lock);
  } finally {
    try {
      removeWithRetry(temp);
    } catch {}
  }
  if (taken) return true;

  let content: string;
  try {
    content = readFileSync(lock, "utf8");
  } catch {
    return false;
  }
  if (content.trim() === owner) return true;
  const parsed = parseOwner(content);
  if (!parsed || alive(parsed.pid)) return false;
  breakStale(lock, content, id);
  return false;
}

// Replays restore to the recorded project root, so two runs of forks that share it (e.g. two models) must take turns.
export async function lockReplayPath(dir: string, pollMs = 10_000): Promise<() => void> {
  const lock = `${dir}.replay-lock`;
  const id = randomUUID();
  const owner = `${process.pid} ${id}`;
  while (!tryTake(lock, owner, id)) await Bun.sleep(pollMs);
  let released = false;
  return () => {
    if (released) return;
    let content: string;
    try {
      content = readFileSync(lock, "utf8");
    } catch {
      released = true;
      return;
    }
    if (content.trim() !== owner) return;
    removeWithRetry(lock);
    released = true;
  };
}
