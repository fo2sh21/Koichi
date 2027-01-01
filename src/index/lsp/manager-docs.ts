import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { containedIn, norm } from "../../tools/contracts.ts";
import { safeCanonicalAbs } from "../../tools/path-policy.ts";
import { FLOOR_DIRS, readIndexable } from "../listing.ts";
import type { LspClient } from "./client.ts";
import type { Diagnostic } from "./diff.ts";
import { normalizeExtension, type LspServerRow } from "./registry.ts";
import type { ResolvedServerOk } from "./resolve.ts";

export const DEFAULT_MAX_TRACKED_DOCS = 64;

export type FileChangeType = "created" | "changed" | "deleted";
export interface FileChange {
  readonly abs: string;
  readonly type: FileChangeType;
}

export interface LspLaunchSpec {
  readonly row: LspServerRow;
  readonly resolved: ResolvedServerOk;
  readonly stateDir: string;
  readonly env?: Record<string, string | undefined>;
}

export interface TouchInput {
  readonly server: LspLaunchSpec;
  readonly root: string;
  readonly abs: string;
}

export interface BeforeInput {
  readonly root: string;
  readonly abs: string;
  readonly serverName?: string;
  readonly signal?: AbortSignal;
}

export interface AfterInput {
  readonly abs: string;
  readonly serverName?: string;
  readonly signal?: AbortSignal;
  readonly preContent?: string;
  readonly preSha256?: string | null;
}

export interface BaselineToken {
  readonly id: number;
  readonly serverKey: string;
  readonly entryId: number;
  readonly root: string;
  readonly editedRel: string;
  readonly editedContent: string;
  readonly scope: readonly string[];
  readonly byFile: ReadonlyMap<string, { readonly content: string; readonly diagnostics: readonly Diagnostic[] }>;
  readonly docVersions: ReadonlyMap<string, number>;
  readonly createdAt: number;
}

export type LspServerState = "starting" | "ready" | "backoff" | "failed" | "stopped";

export interface LspServerStatus {
  readonly name: string;
  readonly root: string;
  readonly state: LspServerState;
  readonly restarts: number;
  readonly consecutiveTimeouts: number;
  readonly openDocs: number;
  readonly inFlight: number;
  readonly file?: string;
  readonly args?: readonly string[];
  readonly lastError?: string;
  readonly mode?: "pull" | "push";
  readonly lastUsedAt: number;
}

export interface LspFailedEvent {
  readonly type: "failed";
  readonly name: string;
  readonly root: string;
  readonly reason: string;
  readonly restarts: number;
}

export type TimerHandle = unknown;

export interface LspManagerOptions {
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => TimerHandle;
  readonly clearTimer?: (handle: TimerHandle) => void;
  readonly maxServers?: number;
  readonly maxOpenDocs?: number;
  readonly beforeTimeoutMs?: number;
  readonly afterTimeoutMs?: number;
  readonly siblingSettleMs?: number;
  readonly startLimitMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly evictAfterMs?: number;
  readonly hangMs?: number;
  readonly maxRestarts?: number;
  readonly backoffMs?: (attempt: number) => number;
  readonly consecutiveTimeoutLimit?: number;
  readonly onEvent?: (event: LspFailedEvent) => void;
}

export interface TrackedDoc {
  rel: string;
  abs: string;
  languageId: string;
  text: string;
  changeCount: number;
  lastSentCount: number;
  lastUsedAt: number;
  openedOnClient: boolean;
}

export interface ServerEntry {
  id: number;
  key: string;
  spec: LspLaunchSpec;
  root: string;
  floor: (abs: string) => boolean;
  state: LspServerState;
  client: LspClient | null;
  docs: Map<string, TrackedDoc>;
  pendingChanges: FileChange[];
  restarts: number;
  consecutiveTimeouts: number;
  firstTimeoutAt: number | null;
  lastOutputAt: number;
  lastProgressAt?: number | null;
  inFlight: number;
  lastUsedAt: number;
  lastError?: string;
  intentionalStop: boolean;
  idleTimer: TimerHandle | null;
  backoffTimer: TimerHandle | null;
}

export const CHANGE_TYPE_CODE: Readonly<Record<FileChangeType, 1 | 2 | 3>> = {
  created: 1,
  changed: 2,
  deleted: 3,
};

export function serverKeyOf(name: string, rootReal: string): string {
  return `${name}\n${norm(rootReal)}`;
}

function sameEnv(a: Record<string, string | undefined> | undefined, b: Record<string, string | undefined> | undefined): boolean {
  const entries = (env: Record<string, string | undefined> | undefined) =>
    Object.entries(env ?? {})
      .filter(([, v]) => v !== undefined)
      .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  const ae = entries(a);
  const be = entries(b);
  if (ae.length !== be.length) return false;
  return ae.every(([k, v], i) => k === be[i]![0] && v === be[i]![1]);
}

export function sameLaunchSpec(a: LspLaunchSpec, b: LspLaunchSpec): boolean {
  if (a.stateDir !== b.stateDir) return false;
  if (a.resolved.file !== b.resolved.file) return false;
  if (a.resolved.args.length !== b.resolved.args.length) return false;
  if (!a.resolved.args.every((arg, i) => arg === b.resolved.args[i])) return false;
  if ((a.resolved.fromProject === true) !== (b.resolved.fromProject === true)) return false;
  if (a.resolved.digest !== b.resolved.digest) return false;
  return sameEnv(a.env, b.env);
}

export function relInsideRoot(rootReal: string, abs: string, floor: (p: string) => boolean): { rel: string; absReal: string } | null {
  const resolved = resolve(abs);
  const absReal = safeCanonicalAbs(resolved);
  if (!containedIn(rootReal, absReal)) return null;
  const relRaw = relative(rootReal, absReal);
  if (relRaw === "" || isAbsolute(relRaw) || relRaw.startsWith("..") || relRaw.includes(`..${sep}`)) return null;
  const parts = relRaw.split(sep);
  if (parts.some((p) => FLOOR_DIRS.has(p.toLowerCase()))) return null;
  if (floor(absReal) || floor(resolved)) return null;
  return { rel: parts.join("/"), absReal };
}

export function supportsExt(row: LspServerRow, abs: string): boolean {
  const ext = normalizeExtension(extname(abs));
  return row.languages.some((l) => l.ext === ext);
}

function languageIdFor(row: LspServerRow, rel: string): string {
  const ext = normalizeExtension(extname(rel));
  return row.languages.find((l) => l.ext === ext)?.languageId ?? row.languages[0]?.languageId ?? "plaintext";
}

export function trackDoc(entry: ServerEntry, rel: string, abs: string, text: string, nowMs: number): TrackedDoc {
  const existing = entry.docs.get(rel);
  if (existing) {
    if (existing.text !== text) {
      existing.text = text;
      existing.changeCount++;
    }
    existing.abs = abs;
    existing.lastUsedAt = nowMs;
    return existing;
  }
  if (entry.docs.size >= DEFAULT_MAX_TRACKED_DOCS) {
    const oldest = [...entry.docs.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
    if (oldest && entry.client?.isReady) closeDoc(entry, entry.client, oldest.rel);
    else if (oldest) entry.docs.delete(oldest.rel);
  }
  const created: TrackedDoc = {
    rel,
    abs,
    languageId: languageIdFor(entry.spec.row, rel),
    text,
    changeCount: 1,
    lastSentCount: 0,
    lastUsedAt: nowMs,
    openedOnClient: false,
  };
  entry.docs.set(rel, created);
  return created;
}

export type DocStateOutcome = "unchanged" | "changed" | "not sent";

export function sendDocState(client: LspClient, doc: TrackedDoc): DocStateOutcome {
  if (!doc.openedOnClient) {
    if (client.didOpen(doc.abs, doc.languageId, doc.text) === "not sent") return "not sent";
    doc.openedOnClient = true;
    doc.lastSentCount = doc.changeCount;
    return "changed";
  }
  if (doc.lastSentCount !== doc.changeCount) {
    if (client.didChange(doc.abs, doc.text) === 0) return "not sent";
    doc.lastSentCount = doc.changeCount;
    return "changed";
  }
  return "unchanged";
}

export function syncOpenDocs(entry: ServerEntry, client: LspClient, skipRel?: string): void {
  for (const doc of [...entry.docs.values()]) {
    if (skipRel !== undefined && doc.rel === skipRel) continue;
    const read = readIndexable(entry.root, doc.rel, { stateDir: entry.spec.stateDir });
    if (!read.ok) {
      closeDoc(entry, client, doc.rel);
      continue;
    }
    if (read.text !== doc.text) {
      doc.text = read.text;
      doc.changeCount++;
    }
    if (sendDocState(client, doc) === "not sent") closeDoc(entry, client, doc.rel);
  }
}

export function closeDoc(entry: ServerEntry, client: LspClient, rel: string): void {
  const doc = entry.docs.get(rel);
  if (!doc) return;
  entry.docs.delete(rel);
  if (doc.openedOnClient && client.isReady) client.didClose(doc.abs);
}

export function otherOpenDocs(entry: ServerEntry, editedRel: string, limit: number): TrackedDoc[] {
  return [...entry.docs.values()]
    .filter((doc) => doc.rel !== editedRel && doc.openedOnClient)
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    .slice(0, limit);
}
