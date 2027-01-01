import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const startCache = new Map<number, number | null>();

function linuxStartMs(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    // Field 2 (comm) can hold spaces and parentheses; the fields after the last ")" start at field 3.
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    const ticks = Number(fields[19]);
    if (!Number.isFinite(ticks)) return null;
    const match = /^btime\s+(\d+)/m.exec(readFileSync("/proc/stat", "utf8"));
    const btime = match ? Number(match[1]) : NaN;
    if (!Number.isFinite(btime)) return null;
    return btime * 1000 + ticks * 10;
  } catch {
    return null;
  }
}

function macStartMs(pid: number): number | null {
  const res = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
    env: { ...process.env, LC_ALL: "C" },
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  if (res.status !== 0 || typeof res.stdout !== "string") return null;
  const ms = Date.parse(res.stdout.trim());
  return Number.isFinite(ms) ? ms : null;
}

function windowsStartMs(pid: number): number | null {
  const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
  const powershell = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script =
    "& { param($p) $proc = Get-Process -Id ([int]$p) -ErrorAction Stop; [DateTimeOffset]::new($proc.StartTime).ToUnixTimeMilliseconds() }";
  const res = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script, String(pid)], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (res.status !== 0 || typeof res.stdout !== "string") return null;
  const text = res.stdout.trim();
  if (!/^\d+$/.test(text)) return null;
  const ms = Number(text);
  return Number.isSafeInteger(ms) ? ms : null;
}

export function getProcessStartTimeMs(pid: number): number | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (startCache.has(pid)) return startCache.get(pid) ?? null;
  let ms: number | null = null;
  if (process.platform === "linux") ms = linuxStartMs(pid);
  else if (process.platform === "darwin") ms = macStartMs(pid);
  else if (process.platform === "win32") ms = windowsStartMs(pid);
  startCache.set(pid, ms);
  return ms;
}
