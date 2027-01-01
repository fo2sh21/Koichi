import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const startCache = new Map<number, number>();

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const WINDOWS_TO_UNIX_EPOCH_100NS = 116444736000000000n;
const POWERSHELL_TIMEOUT_MS = 15000;

interface Kernel32Api {
  OpenProcess(access: number, inherit: number, pid: number): bigint;
  GetProcessTimes(process: bigint, creation: Uint8Array, exit: Uint8Array, kernel: Uint8Array, user: Uint8Array): number;
  CloseHandle(handle: bigint): number;
}

const requireHere = createRequire(import.meta.url);

let loaded = false;
let api: Kernel32Api | null = null;

function kernel32(): Kernel32Api | null {
  if (loaded) return api;
  loaded = true;
  if (process.platform !== "win32" || typeof process.versions.bun !== "string") return null;
  if (process.arch !== "x64" && process.arch !== "arm64") return null;
  try {
    const { dlopen } = requireHere("bun:ffi") as {
      dlopen(path: string, fns: Record<string, { args: readonly string[]; returns: string }>): { symbols: unknown };
    };
    const library = dlopen("kernel32.dll", {
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
      GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
      CloseHandle: { args: ["u64"], returns: "i32" },
    });
    api = library.symbols as Kernel32Api;
  } catch {
    api = null;
  }
  return api;
}

function windowsDirectStartMs(pid: number): number | null {
  const k = kernel32();
  if (k === null) return null;
  try {
    const handle = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (handle === 0n) return null;
    try {
      const creation = new Uint8Array(8);
      const exit = new Uint8Array(8);
      const kernel = new Uint8Array(8);
      const user = new Uint8Array(8);
      if (k.GetProcessTimes(handle, creation, exit, kernel, user) === 0) return null;
      const view = new DataView(creation.buffer);
      const filetime = (BigInt(view.getUint32(4, true)) << 32n) | BigInt(view.getUint32(0, true));
      const ms = Number((filetime - WINDOWS_TO_UNIX_EPOCH_100NS) / 10000n);
      return Number.isSafeInteger(ms) ? ms : null;
    } finally {
      try {
        k.CloseHandle(handle);
      } catch {}
    }
  } catch {
    return null;
  }
}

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

function windowsStartMsByPowerShell(pid: number): number | null {
  const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
  const powershell = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script =
    "& { param($p) $proc = Get-Process -Id ([int]$p) -ErrorAction Stop; [DateTimeOffset]::new($proc.StartTime).ToUnixTimeMilliseconds() }";
  const res = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script, String(pid)], {
    encoding: "utf8",
    timeout: POWERSHELL_TIMEOUT_MS,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (res.status !== 0 || typeof res.stdout !== "string") return null;
  const text = res.stdout.trim();
  if (!/^\d+$/.test(text)) return null;
  const ms = Number(text);
  return Number.isSafeInteger(ms) ? ms : null;
}

function platformStartMs(pid: number, fallback: (pid: number) => number | null): number | null {
  if (process.platform === "linux") return linuxStartMs(pid);
  if (process.platform === "darwin") return macStartMs(pid);
  if (process.platform === "win32") {
    const direct = windowsDirectStartMs(pid);
    return direct !== null ? direct : fallback(pid);
  }
  return null;
}

export function cachedProcessStartTimeMs(
  pid: number,
  lookup: (pid: number) => number | null,
): number | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const cached = startCache.get(pid);
  if (cached !== undefined) return cached;
  const ms = lookup(pid);
  if (ms !== null) startCache.set(pid, ms);
  return ms;
}

export function getProcessStartTimeMsWithFallback(
  pid: number,
  fallback: (pid: number) => number | null,
): number | null {
  return cachedProcessStartTimeMs(pid, (p) => platformStartMs(p, fallback));
}

export function getProcessStartTimeMs(pid: number): number | null {
  return getProcessStartTimeMsWithFallback(pid, windowsStartMsByPowerShell);
}
