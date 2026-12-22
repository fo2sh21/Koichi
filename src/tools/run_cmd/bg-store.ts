import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { scrubSecrets } from "../../core/event-log.ts";
import { unscrubHomeDir } from "../home-path.ts";
import { existingStateSubdir, initStateDir, writeTmpThenRename } from "../../core/state-dir.ts";

export const BG_PROCESSES_FILE = "processes.json";

export interface BgRecord {
  handle: string;
  pid: number;
  runId: string;
  background: "run" | "detached";
  command: string;
  cwd: string;
  startedAtMs: number;
  image: string;
}

function isBgRecord(value: unknown): value is BgRecord {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.handle === "string" &&
    typeof rec.pid === "number" &&
    typeof rec.runId === "string" &&
    (rec.background === "run" || rec.background === "detached") &&
    typeof rec.command === "string" &&
    typeof rec.cwd === "string" &&
    typeof rec.startedAtMs === "number" &&
    typeof rec.image === "string"
  );
}

export function listDetachedProcesses(stateDirInput: string | undefined): BgRecord[] {
  const dir = existingStateSubdir(stateDirInput);
  if (!dir) return [];
  const file = join(dir, BG_PROCESSES_FILE);
  if (!existsSync(file)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isBgRecord).map((r) => ({ ...r, cwd: unscrubHomeDir(r.cwd) }));
  } catch {
    return [];
  }
}

export function saveDetachedRecords(stateDirInput: string | undefined, records: BgRecord[]): void {
  const { stateDir } = initStateDir(stateDirInput);
  const scrubbed = records.map((r) => ({ ...r, command: scrubSecrets(r.command), cwd: scrubSecrets(r.cwd) }));
  const data = Buffer.from(JSON.stringify(scrubbed, null, 2), "utf8");
  const tmp = join(stateDir, `.tmp-processes-${randomBytes(6).toString("hex")}`);
  writeTmpThenRename(tmp, join(stateDir, BG_PROCESSES_FILE), data, 0o600);
}

export function removeDetachedRecord(stateDirInput: string | undefined, handle: string): void {
  saveDetachedRecords(stateDirInput, listDetachedProcesses(stateDirInput).filter((r) => r.handle !== handle));
}

export async function processImageMatches(pid: number, image: string): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === "win32") {
    let systemRoot: string | undefined;
    for (const k of Object.keys(process.env)) {
      if (k.toUpperCase() === "SYSTEMROOT" && process.env[k]) systemRoot = process.env[k];
    }
    const tasklist = systemRoot ? `${systemRoot}\\System32\\tasklist.exe` : "C:\\Windows\\System32\\tasklist.exe";
    const out = spawnSync(tasklist, ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
    });
    if (out.error || out.status !== 0 || typeof out.stdout !== "string") return false;
    for (const line of out.stdout.split("\n")) {
      const m = line.match(/^"([^"]+)","\s*(\d+)"?/);
      if (m && Number(m[2]) === pid) return m[1]!.toLowerCase() === image.toLowerCase();
    }
    return false;
  }
  try {
    const comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    if (comm.length > 0) return basename(comm) === image;
  } catch {
    return false;
  }
  const ps = spawnSync("ps", ["-p", String(pid), "-o", "comm="], { shell: false, windowsHide: true, encoding: "utf8" });
  if (!ps.error && ps.status === 0 && typeof ps.stdout === "string") {
    const name = basename(ps.stdout.trim());
    if (name.length > 0) return name === image;
  }
  return false;
}
