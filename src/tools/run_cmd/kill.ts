import { spawn } from "node:child_process";

export function taskkillPath(env: Record<string, string | undefined> = process.env): string {
  if (process.platform === "win32") {
    for (const k of Object.keys(env)) {
      if (k.toUpperCase() === "SYSTEMROOT" && env[k]) return `${env[k]}\\System32\\taskkill.exe`;
    }
  }
  return "C:\\Windows\\System32\\taskkill.exe";
}

export async function killProcessTree(pids: readonly number[]): Promise<void> {
  const live = pids.filter((p) => Number.isInteger(p) && p > 0);
  if (live.length === 0) return;
  if (process.platform === "win32") {
    for (const pid of live) {
      await new Promise<void>((resolve) => {
        const killer = spawn(taskkillPath(), ["/PID", String(pid), "/T", "/F"], {
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        });
        killer.on("error", () => resolve());
        killer.on("close", () => resolve());
      });
    }
    return;
  }
  for (const pid of live) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        continue;
      }
    }
  }
}
