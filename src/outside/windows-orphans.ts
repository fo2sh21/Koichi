import { spawn } from "node:child_process";
import { killProcessTree } from "../tools/run_cmd/kill.ts";

const QUERY_TIMEOUT_MS = 10_000;
const START_SLACK_MS = 5;
const EXIT_SLACK_MS = 5;
const MAX_OUTPUT_CHARS = 1_000_000;

const SNAPSHOT_END = "---KOICHI-SNAPSHOT-END---";
const STOP_END = "---KOICHI-STOP-END---";

export interface OrphanCandidate {
  readonly pid: number;
  readonly createdAt: number | null;
}

export interface ProcessRow extends OrphanCandidate {
  readonly parentPid: number;
}

export interface DescendantSnapshot {
  readonly ready: Promise<readonly OrphanCandidate[]>;
  /** Stops snapshot processes still alive with the same creation time. Never rejects. */
  stop(): Promise<void>;
  /** Ends the helper without stopping anything. */
  dispose(): void;
}

/** Keeps only children created between our program's start and its exit. */
export function selectOrphanPids(candidates: readonly OrphanCandidate[], startedAt: number, exitedAt: number): number[] {
  if (!Number.isFinite(startedAt) || !Number.isFinite(exitedAt)) return [];
  const earliest = startedAt - START_SLACK_MS;
  const latest = exitedAt + EXIT_SLACK_MS;
  const chosen: number[] = [];
  for (const candidate of candidates) {
    if (!Number.isInteger(candidate.pid) || candidate.pid <= 0) continue;
    const createdAt = candidate.createdAt;
    if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) continue;
    if (createdAt < earliest || createdAt > latest) continue;
    if (!chosen.includes(candidate.pid)) chosen.push(candidate.pid);
  }
  return chosen;
}

function powerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  let root = "C:\\Windows";
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "SYSTEMROOT" && env[key]) {
      root = env[key]!;
      break;
    }
  }
  const base = root.replace(/[\\/]+$/, "");
  return `${base}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

function queryScript(pid: number): string {
  return `$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | ForEach-Object { $t = '-'; try { $d = $_.CreationDate; if ($null -ne $d) { $t = [DateTimeOffset]::new($d.ToUniversalTime()).ToUnixTimeMilliseconds() } } catch { $t = '-' }; "$($_.ProcessId) $t" }`;
}

function parseRows(text: string): OrphanCandidate[] {
  const rows: OrphanCandidate[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(-?\d+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const createdAt = Number(match[2]);
    if (Number.isSafeInteger(pid) && pid > 0 && Number.isFinite(createdAt)) rows.push({ pid, createdAt });
  }
  return rows;
}

function listChildren(pid: number): Promise<OrphanCandidate[]> {
  return new Promise((resolve) => {
    let done = false;
    let text = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (rows: OrphanCandidate[]): void => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(rows);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(powerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", queryScript(pid)], {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      resolve([]);
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish([]);
    }, QUERY_TIMEOUT_MS);
    child.on("error", () => finish([]));
    child.stdout?.on("data", (chunk: Buffer) => {
      if (text.length < MAX_OUTPUT_CHARS) text += chunk.toString("utf8");
    });
    child.on("close", () => finish(parseRows(text)));
  });
}

/** Stops processes on Windows that the program with this pid started and left running when it exited. */
export async function stopOrphansOf(pid: number, startedAt: number, exitedAt: number): Promise<void> {
  if (process.platform !== "win32") return;
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (!Number.isFinite(startedAt) || !Number.isFinite(exitedAt)) return;
  const rows = await listChildren(pid);
  for (const childPid of selectOrphanPids(rows, startedAt, exitedAt)) {
    await killProcessTree([childPid]);
  }
}

function descendantScript(): string {
  return `$ErrorActionPreference = 'Stop'
function Get-Rows {
  Get-CimInstance Win32_Process | ForEach-Object {
    $t = '-'
    try { $d = $_.CreationDate; if ($null -ne $d) { $t = [DateTimeOffset]::new($d.ToUniversalTime()).ToUnixTimeMilliseconds() } } catch { $t = '-' }
    "$($_.ProcessId) $($_.ParentProcessId) $t"
  }
}
Get-Rows
Write-Output '${SNAPSHOT_END}'
$line = [Console]::In.ReadLine()
if ($null -ne $line -and $line.Trim().Length -gt 0) {
  $want = @{}
  foreach ($pair in $line.Trim().Split(',')) {
    $parts = $pair.Split(':')
    if ($parts.Length -eq 2) { $want[[int]$parts[0]] = [long]$parts[1] }
  }
  Get-CimInstance Win32_Process | ForEach-Object {
    $p = [int]$_.ProcessId
    if ($want.ContainsKey($p)) {
      $t = '-'
      try { $d = $_.CreationDate; if ($null -ne $d) { $t = [DateTimeOffset]::new($d.ToUniversalTime()).ToUnixTimeMilliseconds() } } catch { $t = '-' }
      if ($t -ne '-' -and [long]$t -eq [long]$want[$p]) {
        Stop-Process -Id $p -Force -ErrorAction SilentlyContinue
      }
    }
  }
}
Write-Output '${STOP_END}'`;
}

function parseProcessRows(text: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    const createdAt = Number(match[3]);
    if (Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(parentPid) && parentPid >= 0 && Number.isFinite(createdAt)) {
      rows.push({ pid, parentPid, createdAt });
    }
  }
  return rows;
}

export function selectDescendants(rows: readonly ProcessRow[], rootPid: number, startedAt: number): OrphanCandidate[] {
  if (!Number.isInteger(rootPid) || rootPid <= 0 || !Number.isFinite(startedAt)) return [];
  const byParent = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const list = byParent.get(row.parentPid);
    if (list) list.push(row);
    else byParent.set(row.parentPid, [row]);
  }
  const chosen: OrphanCandidate[] = [];
  const seen = new Set<number>([rootPid]);
  const queue: Array<{ pid: number; createdAt: number }> = [{ pid: rootPid, createdAt: startedAt }];
  for (let i = 0; i < queue.length; i++) {
    const parent = queue[i]!;
    const earliest = parent.createdAt - START_SLACK_MS;
    for (const child of byParent.get(parent.pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      if (typeof child.createdAt !== "number" || !Number.isFinite(child.createdAt)) continue;
      if (child.createdAt < earliest) continue;
      chosen.push({ pid: child.pid, createdAt: child.createdAt });
      queue.push({ pid: child.pid, createdAt: child.createdAt });
    }
  }
  return chosen;
}

/**
 * Starts one helper that records every descendant of `pid` with its creation time while the program is
 * still alive. Call `stop()` after the program was stopped; calling `dispose()` without `stop()` kills nothing.
 */
export function snapshotDescendants(pid: number, startedAt: number): DescendantSnapshot | null {
  if (process.platform !== "win32") return null;
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(startedAt)) return null;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(powerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", descendantScript()], {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
  let text = "";
  let stage: "snapshot" | "stopping" | "done" = "snapshot";
  let candidates: readonly OrphanCandidate[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let readyDone = false;
  let stopDone = false;
  let resolveReady!: (rows: readonly OrphanCandidate[]) => void;
  let resolveStop!: () => void;
  const ready = new Promise<readonly OrphanCandidate[]>((resolve) => {
    resolveReady = resolve;
  });
  const stopped = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });
  const finishReady = (rows: readonly OrphanCandidate[]): void => {
    if (readyDone) return;
    readyDone = true;
    candidates = rows;
    resolveReady(rows);
  };
  const finishStop = (): void => {
    if (stopDone) return;
    stopDone = true;
    resolveStop();
  };
  const killHelper = (): void => {
    try {
      child.stdin?.end();
    } catch {}
    try {
      child.kill();
    } catch {}
  };
  const armTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      finishReady([]);
      finishStop();
      killHelper();
    }, QUERY_TIMEOUT_MS);
    timer.unref?.();
  };
  armTimer();
  child.on("error", () => {
    finishReady([]);
    finishStop();
  });
  child.on("close", () => {
    finishReady([]);
    finishStop();
  });
  child.stdin?.on("error", () => {});
  child.stdout?.on("data", (chunk: Buffer) => {
    if (text.length >= MAX_OUTPUT_CHARS) return;
    text += chunk.toString("utf8");
    if (stage === "snapshot") {
      const end = text.indexOf(SNAPSHOT_END);
      if (end === -1) return;
      stage = "stopping";
      const rows = parseProcessRows(text.slice(0, end));
      text = "";
      finishReady(selectDescendants(rows, pid, startedAt));
      return;
    }
    if (stage === "stopping" && text.includes(STOP_END)) {
      stage = "done";
      finishStop();
      killHelper();
    }
  });
  return {
    ready,
    stop(): Promise<void> {
      void ready.then(() => {
        if (candidates.length === 0) {
          finishStop();
          killHelper();
          return;
        }
        if (stage === "done") {
          finishStop();
          return;
        }
        try {
          const list = candidates.map((c) => `${c.pid}:${c.createdAt}`).join(",");
          child.stdin?.write(`${list}\n`);
        } catch {
          finishStop();
        }
      });
      return stopped;
    },
    dispose(): void {
      finishReady(candidates);
      finishStop();
      if (timer !== undefined) clearTimeout(timer);
      killHelper();
    },
  };
}
