import { appendFileSync, closeSync, fstatSync, lstatSync, openSync, readSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { scrubStringLarge } from "../core/scrub.ts";
import { defaultStateDir, ensureStateSubdir, existingStateSubdir } from "../core/state-dir.ts";
import { sanitizeText } from "../core/text-sanitize.ts";

export type DaemonLogLevel = "info" | "warn" | "error";

export interface DaemonLogRecord {
  t: string;
  pid: number;
  level: DaemonLogLevel;
  msg: string;
}

export interface DaemonLogView {
  path: string;
  recentErrors: number;
  lastError: DaemonLogRecord | null;
}

const LOG_FILE = "daemon.log";
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_MESSAGE_CHARS = 8000;
const TAIL_BYTES = 64 * 1024;
const RECENT_MS = 24 * 60 * 60 * 1000;

export function daemonLogPath(stateDir: string | undefined): string {
  return join(resolve(stateDir ?? defaultStateDir()), "logs", LOG_FILE);
}

function rotateIfFull(path: string, maxFileBytes: number): void {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st || st.size < maxFileBytes) return;
  try {
    renameSync(path, `${path}.1`);
  } catch {}
}

function cleanMessage(raw: string): string {
  // Scrub before cutting: a cut secret no longer matches its pattern.
  const clean = scrubStringLarge(sanitizeText(raw));
  return clean.length > MAX_MESSAGE_CHARS ? `${clean.slice(0, MAX_MESSAGE_CHARS)}... [cut]` : clean;
}

/** Never throws and never calls console: the serve wiring sends console output here. */
export function writeDaemonLog(
  stateDir: string | undefined,
  level: DaemonLogLevel,
  message: string,
  opts: { now?: number; maxFileBytes?: number } = {},
): void {
  try {
    const path = join(ensureStateSubdir(stateDir, "logs"), LOG_FILE);
    rotateIfFull(path, opts.maxFileBytes ?? MAX_FILE_BYTES);
    const record: DaemonLogRecord = {
      t: new Date(opts.now ?? Date.now()).toISOString(),
      pid: process.pid,
      level,
      msg: cleanMessage(message),
    };
    appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch {}
}

function readTail(path: string): string {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return "";
  }
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, TAIL_BYTES));
    const read = readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString("utf8", 0, read);
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

function parseRecord(line: string): DaemonLogRecord | null {
  try {
    const r = JSON.parse(line) as Partial<DaemonLogRecord> | null;
    if (typeof r?.t !== "string" || typeof r.msg !== "string" || typeof r.level !== "string") return null;
    return r as DaemonLogRecord;
  } catch {
    return null;
  }
}

export function readDaemonLog(stateDir: string | undefined, now: number = Date.now()): DaemonLogView {
  const view: DaemonLogView = { path: daemonLogPath(stateDir), recentErrors: 0, lastError: null };
  const dir = existingStateSubdir(stateDir, "logs");
  if (!dir) return view;
  const path = join(dir, LOG_FILE);
  for (const line of `${readTail(`${path}.1`)}\n${readTail(path)}`.split("\n")) {
    const record = parseRecord(line);
    if (record?.level !== "error" || !(now - Date.parse(record.t) <= RECENT_MS)) continue;
    view.recentErrors++;
    view.lastError = record;
  }
  return view;
}
