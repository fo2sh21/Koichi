import { readFileSync } from "node:fs";

// A zombie still answers kill(pid, 0) until its parent reaps it, and a parent
// blocked in a sync wait never does. Any read or parse failure means "not a zombie"
// so a live process is never reported dead.
export function isZombiePid(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return false;
    return stat.charAt(close + 2) === "Z";
  } catch {
    return false;
  }
}
