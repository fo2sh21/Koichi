import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SqlDb as Database } from "../core/sqlite.ts";
import { defaultReadTreeEntries, diffTrees, listTreeFiles } from "../core/store/diff.ts";
import { runStoreGc } from "../core/store/gc.ts";
import { setCheckpointPinned } from "../core/store/retention.ts";
import { snapshotWorkspace } from "../core/store/snapshot.ts";
import type { TreeEntry } from "../core/store/tree.ts";
import { hashCanonicalPath } from "../tools/paths.ts";
import {
  belongsTo,
  type CheckpointRecord,
  parseCheckpointId,
  projectRootReal,
  queryCheckpoints,
  requireProjectCheckpoint,
  requireTree,
  sessionOfRun,
  verifiedElsewhere,
} from "./checkpoint-load.ts";
import { stripGlobalFlags } from "./store-cmd.ts";
import { treePatch } from "./tree-patch.ts";

export interface CheckpointCommandContext {
  db: Database;
  stateDir: string;
  projectRoot: string;
  harnessRoot?: string;
}

export type CommandResult = { exitCode: number; output: unknown };

const USAGE =
  "usage: cli.ts checkpoint <list [--session id|--run id] | show <id> | diff <a> [b] [--path p] [--patch file] | log <path> [--session id] [--patch <id> --out file] | pin <id> | unpin <id> | gc [--dry-run] | land <id> ... | bisect <good> <bad> ... -- <cmd>>";

const SUBCOMMANDS = new Set(["list", "show", "diff", "log", "pin", "unpin", "gc"]);

export function isCheckpointSubcommand(s: string | undefined): boolean {
  return s !== undefined && SUBCOMMANDS.has(s);
}

export function takeFlag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`missing value for ${name}`);
  args.splice(i, 2);
  return v;
}

export function takeBool(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i === -1) return false;
  args.splice(i, 1);
  return true;
}

function verdict(json: string | null): { ok: boolean; label: string } | null {
  if (json === null) return null;
  try {
    const v = JSON.parse(json) as { ok?: unknown; label?: unknown };
    return typeof v.ok === "boolean" ? { ok: v.ok, label: typeof v.label === "string" ? v.label : v.ok ? "PASS" : "FAIL" } : null;
  } catch {
    return null;
  }
}

function projectRows(ctx: CheckpointCommandContext, rootReal: string, session?: string, run?: string): CheckpointRecord[] {
  const rows = run
    ? queryCheckpoints(ctx.db, "WHERE c.run_id = ? ORDER BY c.id ASC", [run])
    : session
      ? queryCheckpoints(ctx.db, "WHERE c.run_id IN (SELECT turn_run_id FROM proj_session_runs WHERE run_id = ?) ORDER BY c.id ASC", [session])
      : queryCheckpoints(ctx.db, "ORDER BY c.id ASC", []);
  return rows.filter((c) => belongsTo(ctx.stateDir, c, rootReal));
}

function summary(db: Database, c: CheckpointRecord) {
  const s = sessionOfRun(db, c.runId);
  const v = verdict(c.verifier);
  const elsewhere = v === null ? verifiedElsewhere(db, c)[0] : undefined;
  return {
    checkpointId: c.id,
    runId: c.runId,
    ...(s ? { sessionId: s.sessionId, turn: s.turn } : {}),
    label: c.label,
    trigger: c.trigger,
    createdAt: c.createdAt,
    pinned: c.pinned,
    expired: c.expired,
    verifier: v,
    ...(elsewhere ? { verifiedAt: elsewhere } : {}),
  };
}

function list(ctx: CheckpointCommandContext, args: string[]): CommandResult {
  const session = takeFlag(args, "--session");
  const run = takeFlag(args, "--run");
  if (args.length > 0 || (session && run)) throw new Error(USAGE);
  const rows = projectRows(ctx, projectRootReal(ctx.projectRoot), session, run);
  return { exitCode: 0, output: rows.map((c) => summary(ctx.db, c)) };
}

function show(ctx: CheckpointCommandContext, args: string[]): CommandResult {
  if (args.length !== 1) throw new Error(USAGE);
  const { c, manifest } = requireProjectCheckpoint(ctx.db, ctx.stateDir, parseCheckpointId(args[0], USAGE), projectRootReal(ctx.projectRoot));
  let fileCount: number | null = null;
  if (c.treeRef !== null && !c.expired) {
    try {
      fileCount = listTreeFiles(ctx.stateDir, c.treeRef).length;
    } catch {}
  }
  let flags: unknown = [];
  try {
    flags = c.irreversible ? JSON.parse(c.irreversible) : [];
  } catch {}
  return {
    exitCode: 0,
    output: {
      ...summary(ctx.db, c),
      projectRoot: manifest.projectRootReal,
      treeRef: c.treeRef,
      fileCount,
      skipped: manifest.skipped ?? null,
      flags,
      card: c.card,
      sameTreeVerified: verifiedElsewhere(ctx.db, c),
    },
  };
}

function diskTree(ctx: CheckpointCommandContext, rootReal: string, harnessRoot: string | null | undefined): string {
  const hr = harnessRoot ?? ctx.harnessRoot;
  return snapshotWorkspace({ rootReal, stateDir: ctx.stateDir, ...(hr ? { harnessRoot: hr } : {}) }).treeRef;
}

function changeKind(c: ReturnType<typeof diffTrees>[number]): string {
  if (c.before?.kind === "s" || c.after?.kind === "s") return "not stored";
  if (c.before === null) return "added";
  if (c.after === null) return "deleted";
  return "modified";
}

function diff(ctx: CheckpointCommandContext, args: string[]): CommandResult {
  const only = takeFlag(args, "--path");
  const patchFile = takeFlag(args, "--patch");
  if (args.length < 1 || args.length > 2) throw new Error(USAGE);
  const rootReal = projectRootReal(ctx.projectRoot);
  const a = requireProjectCheckpoint(ctx.db, ctx.stateDir, parseCheckpointId(args[0], USAGE), rootReal);
  const aTree = requireTree(a.c);
  const bTree =
    args[1] !== undefined
      ? requireTree(requireProjectCheckpoint(ctx.db, ctx.stateDir, parseCheckpointId(args[1], USAGE), rootReal).c)
      : diskTree(ctx, rootReal, a.manifest.harnessRoot);
  const filter = only === undefined ? undefined : (rel: string) => rel === only.replace(/\\/g, "/");
  const against = args[1] !== undefined ? `checkpoint ${args[1]}` : "disk";
  if (patchFile !== undefined) {
    const p = treePatch(ctx.stateDir, aTree, bTree, filter);
    writeFileSync(resolve(patchFile), p.text);
    return { exitCode: 0, output: { from: a.c.id, to: against, patch: resolve(patchFile), files: p.files, notInPatch: p.notInPatch } };
  }
  const files = diffTrees(ctx.stateDir, aTree, bTree)
    .filter((c) => filter === undefined || filter(c.rel))
    .map((c) => ({ path: c.rel, change: changeKind(c) }));
  return { exitCode: 0, output: { from: a.c.id, to: against, files } };
}

function entryAt(read: (h: string) => TreeEntry[], treeRef: string, rel: string): TreeEntry | null {
  const parts = rel.split("/");
  let hash = treeRef;
  for (let i = 0; i < parts.length; i++) {
    const e = read(hash).find((x) => x.name === parts[i]);
    if (!e) return null;
    if (i === parts.length - 1) return e.kind === "t" ? null : e;
    if (e.kind !== "t" || e.hash === null) return null;
    hash = e.hash;
  }
  return null;
}

function entryKey(e: TreeEntry | null): string | null {
  return e === null ? null : `${e.kind}:${e.hash ?? ""}:${e.size ?? ""}`;
}

function changedBy(db: Database, prev: CheckpointRecord | null, c: CheckpointRecord, hashes: string[]): string {
  if (c.trigger === "EXTERNAL_USER_EDIT") return "user (outside the agent)";
  const marks = hashes.map(() => "?").join(",");
  const row = db
    .query(
      `SELECT json_extract(payload, '$.tool') AS tool FROM events WHERE kind = 'tool.result' AND id > ? AND id < ? AND json_extract(payload, '$.targetHash') IN (${marks}) ORDER BY id DESC LIMIT 1`,
    )
    .get(prev?.eventId ?? 0, c.eventId, ...hashes) as { tool: string | null } | null;
  return row?.tool ? `agent (${row.tool})` : "unknown (no agent tool touched it)";
}

function log(ctx: CheckpointCommandContext, args: string[]): CommandResult {
  const session = takeFlag(args, "--session");
  const patchAt = takeFlag(args, "--patch");
  const out = takeFlag(args, "--out");
  if (args.length !== 1 || (patchAt !== undefined) !== (out !== undefined)) throw new Error(USAGE);
  const rel = args[0]!.replace(/\\/g, "/").replace(/^\.\//, "");
  const rootReal = projectRootReal(ctx.projectRoot);
  const read = defaultReadTreeEntries(ctx.stateDir);
  const hashes = [...new Set([hashCanonicalPath(join(rootReal, ...rel.split("/"))), hashCanonicalPath(join(resolve(ctx.projectRoot), ...rel.split("/")))])];
  const rows = projectRows(ctx, rootReal, session).filter((c) => c.treeRef !== null && !c.expired);
  const changes: { checkpointId: number; previousCheckpointId: number | null; change: string; by: string; [k: string]: unknown }[] = [];
  let prev: CheckpointRecord | null = null;
  let prevEntry: TreeEntry | null = null;
  for (const c of rows) {
    const e = entryAt(read, c.treeRef!, rel);
    if (prev === null ? e !== null : entryKey(prevEntry) !== entryKey(e)) {
      const change = e === null ? "deleted" : prevEntry === null ? (prev === null ? "present" : "added") : "modified";
      changes.push({ ...summary(ctx.db, c), previousCheckpointId: prev?.id ?? null, change, by: prev === null ? "first checkpoint" : changedBy(ctx.db, prev, c, hashes) });
    }
    prev = c;
    prevEntry = e;
  }
  if (patchAt !== undefined) {
    const id = parseCheckpointId(patchAt, USAGE);
    const hit = changes.find((x) => x.checkpointId === id);
    if (!hit || hit.previousCheckpointId === null) throw new Error(`checkpoint ${id} is not a change to ${rel} with an earlier checkpoint`);
    const from = rows.find((r) => r.id === hit.previousCheckpointId)!;
    const to = rows.find((r) => r.id === id)!;
    const p = treePatch(ctx.stateDir, from.treeRef!, to.treeRef!, (r) => r === rel);
    writeFileSync(resolve(out!), p.text);
    return { exitCode: 0, output: { path: rel, patch: resolve(out!), from: from.id, to: id, notInPatch: p.notInPatch } };
  }
  return { exitCode: 0, output: { path: rel, changes } };
}

function pin(ctx: CheckpointCommandContext, args: string[], on: boolean): CommandResult {
  if (args.length !== 1) throw new Error(USAGE);
  const { c } = requireProjectCheckpoint(ctx.db, ctx.stateDir, parseCheckpointId(args[0], USAGE), projectRootReal(ctx.projectRoot));
  setCheckpointPinned(ctx.db, c.id, on);
  return { exitCode: 0, output: { checkpointId: c.id, pinned: on } };
}

export function runCheckpointCommand(rawArgs: string[], ctx: CheckpointCommandContext): CommandResult {
  const [sub, ...rest] = stripGlobalFlags(rawArgs);
  const args = [...rest];
  switch (sub) {
    case "list":
      return list(ctx, args);
    case "show":
      return show(ctx, args);
    case "diff":
      return diff(ctx, args);
    case "log":
      return log(ctx, args);
    case "pin":
      return pin(ctx, args, true);
    case "unpin":
      return pin(ctx, args, false);
    case "gc": {
      const dryRun = takeBool(args, "--dry-run");
      if (args.length > 0) throw new Error(USAGE);
      return { exitCode: 0, output: runStoreGc(ctx.db, ctx.stateDir, { dryRun }) };
    }
  }
  throw new Error(USAGE);
}
