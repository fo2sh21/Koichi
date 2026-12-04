import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { ensureSafeDir, writeTmpThenRename } from "../state-dir.ts";
import type { RestoreOp } from "./restore-plan.ts";

export interface RestoreJournal {
  v: 1;
  id: string;
  runId: string;
  rootReal: string;
  caseInsensitive: boolean;
  preRestoreTree: string | null;
  targetTree: string | null;
  ops: RestoreOp[];
  state: "prepared" | "applying" | "applied";
  createdAtMs: number;
  meta?: Record<string, unknown>;
}

const ID_RE = /^[0-9a-f]{16}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const DRIVE_RE = /^[a-zA-Z]:/;
const NUL = String.fromCharCode(0);
const CR = String.fromCharCode(13);
const LF = String.fromCharCode(10);

export function journalDir(stateDir: string): string {
  return join(resolve(stateDir), "journals");
}

export function newJournalId(): string {
  return randomBytes(8).toString("hex");
}

function relNameOk(rel: unknown): boolean {
  if (typeof rel !== "string" || rel.length === 0) return false;
  if (rel.includes("\\") || rel.includes(NUL) || rel.includes(CR) || rel.includes(LF)) return false;
  if (DRIVE_RE.test(rel)) return false;
  if (rel.startsWith("/")) return false;
  const segs = rel.split("/");
  for (const s of segs) {
    if (s === "" || s === "." || s === "..") return false;
  }
  return true;
}

function hashOk(h: unknown): h is string {
  return typeof h === "string" && HASH_RE.test(h);
}

function opOk(op: unknown): boolean {
  if (typeof op !== "object" || op === null) return false;
  const o = op as Record<string, unknown>;
  if (o.kind === "write") {
    return relNameOk(o.path) && (o.before === null || hashOk(o.before)) && hashOk(o.after);
  }
  if (o.kind === "delete") {
    return relNameOk(o.path) && hashOk(o.before);
  }
  if (o.kind === "rename") {
    return relNameOk(o.from) && relNameOk(o.path) && hashOk(o.before) && hashOk(o.after);
  }
  return false;
}

function validateJournal(source: string, value: unknown): RestoreJournal {
  const fail = (): never => {
    throw new Error(`invalid restore journal ${source}`);
  };
  if (typeof value !== "object" || value === null) fail();
  const v = value as Record<string, unknown>;
  if (v.v !== 1) fail();
  if (typeof v.id !== "string" || !ID_RE.test(v.id)) fail();
  if (typeof v.runId !== "string" || v.runId.length === 0) fail();
  if (typeof v.rootReal !== "string" || v.rootReal.length === 0) fail();
  if (typeof v.caseInsensitive !== "boolean") fail();
  if (v.preRestoreTree !== null && !hashOk(v.preRestoreTree)) fail();
  if (v.targetTree !== null && !hashOk(v.targetTree)) fail();
  if (!Array.isArray(v.ops) || !v.ops.every(opOk)) fail();
  if (v.state !== "prepared" && v.state !== "applying" && v.state !== "applied") fail();
  if (typeof v.createdAtMs !== "number" || !Number.isFinite(v.createdAtMs)) fail();
  return value as RestoreJournal;
}

export function writeJournal(stateDir: string, j: RestoreJournal): void {
  if (!ID_RE.test(j.id)) throw new Error(`invalid journal id: ${j.id}`);
  const dir = ensureSafeDir(journalDir(stateDir));
  const target = join(dir, `${j.id}.json`);
  const tmp = join(dir, `.tmp-${j.id}-${randomBytes(6).toString("hex")}`);
  writeTmpThenRename(tmp, target, Buffer.from(JSON.stringify(j), "utf8"), 0o600);
}

export function listJournals(stateDir: string): RestoreJournal[] {
  const { journals, invalid } = listJournalsLenient(stateDir);
  if (invalid.length > 0) {
    const name = invalid[0] as string;
    throw new Error(`invalid restore journal ${name}: failed to parse or validate`);
  }
  return journals;
}

export function listJournalsLenient(stateDir: string): { journals: RestoreJournal[]; invalid: string[] } {
  const dir = journalDir(stateDir);
  let names: string[];
  try {
    names = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException | null)?.code === "ENOENT") return { journals: [], invalid: [] };
    throw e;
  }
  const journals: RestoreJournal[] = [];
  const invalid: string[] = [];
  for (const name of names) {
    try {
      const parsed = validateJournal(name, JSON.parse(readFileSync(join(dir, name), "utf8")));
      journals.push(parsed);
    } catch {
      invalid.push(name);
    }
  }
  return { journals, invalid };
}

export function deleteJournal(stateDir: string, id: string): void {
  if (!ID_RE.test(id)) throw new Error(`invalid journal id: ${id}`);
  try {
    unlinkSync(join(journalDir(stateDir), `${id}.json`));
  } catch (e) {
    if ((e as NodeJS.ErrnoException | null)?.code === "ENOENT") return;
    throw e;
  }
}

export type RestoreJournalKind = "rollback" | "rewind";

export function journalKind(meta: unknown): RestoreJournalKind {
  if (typeof meta === "object" && meta !== null && (meta as Record<string, unknown>).kind === "rollback") {
    return "rollback";
  }
  return "rewind";
}
