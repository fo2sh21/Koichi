import { spawn } from "node:child_process";
import { killProcessTree } from "../tools/run_cmd/kill.ts";

const QUERY_TIMEOUT_MS = 10_000;
const START_SLACK_MS = 5;
const EXIT_SLACK_MS = 5;
const MAX_OUTPUT_CHARS = 1_000_000;

export interface OrphanCandidate {
  readonly pid: number;
  readonly createdAt: number | null;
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
