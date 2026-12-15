import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function tryTake(lock: string): boolean {
  try {
    const fd = openSync(lock, "wx");
    writeSync(fd, String(process.pid));
    closeSync(fd);
    return true;
  } catch {
    const pid = Number(readFileSync(lock, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0 && alive(pid)) return false;
    rmSync(lock, { force: true });
    return false;
  }
}

// Replays restore to the recorded project root, so two runs of forks that share it (e.g. two models) must take turns.
export async function lockReplayPath(dir: string): Promise<() => void> {
  const lock = `${dir}.replay-lock`;
  while (!tryTake(lock)) await Bun.sleep(10_000);
  return () => rmSync(lock, { force: true });
}
