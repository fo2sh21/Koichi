import { isAbsolute, join, relative, resolve } from "node:path";
import type { SqlDb as Database } from "../sqlite.ts";
import { appendEvent, type LogEvent } from "../event-log.ts";
import { readManifest, writeManifest } from "../state-dir.ts";
import { containedIn, hashCanonicalPath, rootRealOf } from "../../tools/contracts.ts";
import { unscrubHomeDir } from "../checkpoint-multipath.ts";
import type { SnapshotResult } from "./snapshot.ts";

export const HOOK_CHANGED_EVENT = "hook.changed";
export const HOOK_CHANGED_MAX_FILES = 2000;
const INLINE_FILES_MAX_BYTES = 180_000;
const NOTE_MAX_FILES = 10;

export const JANITOR_UNKNOWN_NOTE =
  "An edit hook ran, but Koichi could not check what it changed. Read files again before editing.";

export function formatJanitorNote(rels: readonly string[], total = rels.length): string {
  const shown = rels.slice(0, NOTE_MAX_FILES).join(", ");
  if (total === 1) return `An edit hook changed ${shown}. Read it again before editing.`;
  const extra = total - NOTE_MAX_FILES;
  if (extra > 0) {
    return `An edit hook changed ${total} files: ${shown}, and ${extra} more. Read them again before editing.`;
  }
  return `An edit hook changed ${total} files: ${shown}. Read them again before editing.`;
}

export type HookChangedWhen = "edit" | "settled";

export interface HookChangedFileInput {
  readonly path: string;
  readonly absHash?: string;
  readonly postSha256: string | null;
  readonly created?: true;
  readonly unknown?: true;
}

export interface HookChangedFile {
  readonly path: string;
  readonly absHash: string;
  readonly postSha256: string | null;
  readonly created?: true;
  readonly unknown?: true;
}

export interface HookChangedRunner {
  readonly hook: string;
  readonly hash: string;
}

export interface HookChangedPayload {
  readonly hook: string;
  readonly hash: string;
  readonly hooks?: readonly HookChangedRunner[];
  readonly when: HookChangedWhen;
  readonly files: readonly HookChangedFile[];
  readonly checkpointEventId?: number;
  readonly truncated?: true;
  readonly incomplete?: true;
  readonly incompleteReason?: string;
  readonly fileCount?: number;
  readonly filesManifestRef?: string;
}

export interface AppendHookChangedInput {
  readonly hook: string;
  readonly hash: string;
  readonly hooks?: readonly HookChangedRunner[];
  readonly when: HookChangedWhen;
  readonly files: readonly HookChangedFileInput[];
  readonly projectRoot: string;
  readonly stateDir?: string;
  readonly checkpointEventId?: number;
  readonly incomplete?: true;
  readonly incompleteReason?: string;
}

export interface ParsedHookChanged {
  readonly eventId: number;
  readonly seq: number;
  readonly hook: string;
  readonly hash: string;
  readonly hooks?: readonly HookChangedRunner[];
  readonly when: HookChangedWhen;
  readonly files: readonly HookChangedFile[];
  readonly truncated: boolean;
  readonly incomplete?: true;
  readonly incompleteReason?: string;
  readonly fileCount: number;
  readonly checkpointEventId?: number;
}

function normalizeEntry(rootReal: string, entry: HookChangedFileInput): HookChangedFile {
  const abs = isAbsolute(entry.path) ? resolve(entry.path) : resolve(rootReal, entry.path);
  const rel = relative(rootReal, abs).replaceAll("\\", "/");
  return {
    path: rel,
    absHash: entry.absHash ?? hashCanonicalPath(abs),
    postSha256: entry.postSha256,
    ...(entry.created === true ? { created: true as const } : {}),
    ...(entry.unknown === true ? { unknown: true as const } : {}),
  };
}

export function appendHookChanged(db: Database, runId: string, input: AppendHookChangedInput): LogEvent {
  const rootReal = rootRealOf(input.projectRoot) ?? resolve(input.projectRoot);
  const total = input.files.length;
  const truncated = total > HOOK_CHANGED_MAX_FILES;
  const storedFiles = input.files.slice(0, HOOK_CHANGED_MAX_FILES).map((entry) => normalizeEntry(rootReal, entry));
  const filesManifestRef =
    input.stateDir && storedFiles.length > 0 ? writeManifest(input.stateDir, { files: storedFiles }) : undefined;
  const inlineFits = Buffer.byteLength(JSON.stringify(storedFiles), "utf8") <= INLINE_FILES_MAX_BYTES;
  const payload: HookChangedPayload = {
    hook: input.hook,
    hash: input.hash,
    ...(input.hooks && input.hooks.length > 0 ? { hooks: input.hooks.map((r) => ({ hook: r.hook, hash: r.hash })) } : {}),
    when: input.when,
    files: inlineFits || !filesManifestRef ? storedFiles : [],
    ...(input.checkpointEventId !== undefined ? { checkpointEventId: input.checkpointEventId } : {}),
    ...(truncated ? { truncated: true as const } : {}),
    ...(input.incomplete === true ? { incomplete: true as const } : {}),
    ...(input.incompleteReason !== undefined ? { incompleteReason: input.incompleteReason } : {}),
    ...(truncated || !inlineFits ? { fileCount: total } : {}),
    ...(filesManifestRef ? { filesManifestRef } : {}),
  };
  return appendEvent(db, runId, HOOK_CHANGED_EVENT, payload, { actor: "kernel" });
}

function parseFileEntry(raw: unknown): HookChangedFile | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.path !== "string" || typeof rec.absHash !== "string") return null;
  if (rec.postSha256 !== null && typeof rec.postSha256 !== "string") return null;
  return {
    path: rec.path,
    absHash: rec.absHash,
    postSha256: rec.postSha256,
    ...(rec.created === true ? { created: true as const } : {}),
    ...(rec.unknown === true ? { unknown: true as const } : {}),
  };
}

function parseRunnerList(raw: unknown): HookChangedRunner[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: HookChangedRunner[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.hook === "string" && typeof rec.hash === "string") {
      out.push({ hook: rec.hook, hash: rec.hash });
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseFileList(raw: unknown): HookChangedFile[] | null {
  if (!Array.isArray(raw)) return null;
  const out: HookChangedFile[] = [];
  for (const item of raw) {
    const parsed = parseFileEntry(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

export function parseHookChangedEvent(
  event: { id?: number; seq: number; actor?: string; kind?: string; payload: string },
  opts?: { stateDir?: string },
): ParsedHookChanged | null {
  if (event.kind !== undefined && event.kind !== HOOK_CHANGED_EVENT) return null;
  if (event.actor !== undefined && event.actor !== "kernel") return null;
  let parsed: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(event.payload);
    if (typeof raw !== "object" || raw === null) return null;
    parsed = raw as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof parsed.hook !== "string" || typeof parsed.hash !== "string") return null;
  if (parsed.when !== "edit" && parsed.when !== "settled") return null;

  const incomplete = parsed.incomplete === true;
  let truncated = parsed.truncated === true;
  const declaredCount = typeof parsed.fileCount === "number" && Number.isInteger(parsed.fileCount) ? parsed.fileCount : null;
  let files: HookChangedFile[] | null = null;
  let loadedFromManifest = false;

  if (opts?.stateDir && typeof parsed.filesManifestRef === "string") {
    try {
      const manifest = readManifest<{ files?: unknown }>(opts.stateDir, parsed.filesManifestRef);
      const fromManifest = parseFileList(manifest?.files);
      if (fromManifest !== null) {
        files = fromManifest;
        loadedFromManifest = true;
      }
    } catch {}
  }

  if (files === null) {
    files = parseFileList(parsed.files) ?? [];
    if (typeof parsed.filesManifestRef === "string" && !loadedFromManifest && files.length === 0 && (declaredCount === null || declaredCount > 0)) {
      truncated = true;
    }
  }

  if (declaredCount !== null && declaredCount > HOOK_CHANGED_MAX_FILES) truncated = true;
  if (files.length > HOOK_CHANGED_MAX_FILES) {
    files = files.slice(0, HOOK_CHANGED_MAX_FILES);
    truncated = true;
  }

  const runners = parseRunnerList(parsed.hooks);
  return {
    eventId: event.id ?? -1,
    seq: event.seq,
    hook: parsed.hook,
    hash: parsed.hash,
    ...(runners ? { hooks: runners } : {}),
    when: parsed.when,
    files,
    truncated,
    ...(incomplete ? { incomplete: true as const } : {}),
    ...(typeof parsed.incompleteReason === "string" ? { incompleteReason: parsed.incompleteReason } : {}),
    fileCount: declaredCount ?? files.length,
    ...(typeof parsed.checkpointEventId === "number" ? { checkpointEventId: parsed.checkpointEventId } : {}),
  };
}

export function hookChangedNote(
  parsed: Pick<ParsedHookChanged, "files" | "fileCount" | "truncated" | "incomplete" | "incompleteReason">,
): string | null {
  if (parsed.incompleteReason === "post_snapshot_failed") return JANITOR_UNKNOWN_NOTE;
  const rels = parsed.files.map((file) => file.path);
  if (rels.length === 0) return parsed.truncated ? JANITOR_UNKNOWN_NOTE : null;
  return formatJanitorNote(rels, Math.max(parsed.fileCount, rels.length));
}

export function hookChangedWholeUnknown(
  parsed: Pick<ParsedHookChanged, "truncated" | "incomplete" | "incompleteReason" | "files">,
): boolean {
  return (
    parsed.truncated ||
    (parsed.incomplete === true &&
      (parsed.incompleteReason === "post_snapshot_failed" ||
        parsed.incompleteReason === "skipped_list_capped" ||
        parsed.incompleteReason === undefined ||
        (parsed.incompleteReason === "unstored_file" && !parsed.files.some((f) => f.unknown === true))))
  );
}

export function hookChangedProblemReason(parsed: Pick<ParsedHookChanged, "truncated" | "incomplete" | "incompleteReason" | "files" | "fileCount">): string {
  if (parsed.truncated) {
    return parsed.fileCount > HOOK_CHANGED_MAX_FILES || parsed.files.length >= HOOK_CHANGED_MAX_FILES
      ? "exceeded 2000 files"
      : "had a file list that could not be loaded";
  }
  if (parsed.incomplete) {
    if (parsed.incompleteReason === "post_snapshot_failed") return "failed its after-hook snapshot";
    if (parsed.incompleteReason === "skipped_list_capped") return "had too many skipped files to list";
    if (parsed.incompleteReason === "unstored_file") return "had unrecorded file hashes";
    return "was incomplete";
  }
  return "had an incomplete file list";
}

export function resolveHookChangedAbs(rootReal: string, file: HookChangedFile): string | null {
  const raw = unscrubHomeDir(file.path);
  if (raw.length === 0 || isAbsolute(raw)) return null;
  const parts = raw.split(/[/\\]+/).filter((part) => part.length > 0);
  if (parts.length === 0 || parts.some((part) => part === "." || part === "..")) return null;
  const candidate = resolve(join(rootReal, ...parts));
  return containedIn(rootReal, candidate) ? candidate : null;
}

const IGNORE_FILE_RE = /(^|\/)(\.gitignore|\.git\/info\/exclude)$/i;

function normRel(rel: string): string {
  const slash = rel.replaceAll("\\", "/").replace(/^\/+/, "");
  return process.platform === "win32" ? slash.toLowerCase() : slash;
}

export function hasIgnoreFileChange(changedRels: readonly string[]): boolean {
  return changedRels.some((rel) => IGNORE_FILE_RE.test(normRel(rel)));
}

export function isJanitorFileCreated(opts: {
  rel: string;
  before: { kind: "f" | "s" } | null;
  afterSha256: string | null;
  beforeSnapshot: Pick<SnapshotResult, "stats" | "skipped" | "unreadablePaths">;
  changedRels: readonly string[];
}): boolean {
  if (opts.afterSha256 === null || opts.before !== null) return false;
  if (hasIgnoreFileChange(opts.changedRels)) return false;
  const { stats, skipped, unreadablePaths } = opts.beforeSnapshot;
  if (stats.large > skipped.large.length) return false;
  if (stats.secret > skipped.secret.length) return false;
  if (stats.unreadable > unreadablePaths.length) return false;
  const key = normRel(opts.rel);
  if (skipped.large.some((p) => normRel(p) === key)) return false;
  if (skipped.secret.some((p) => normRel(p) === key)) return false;
  if (unreadablePaths.some((p) => normRel(p) === key)) return false;
  return true;
}
