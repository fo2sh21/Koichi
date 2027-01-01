import { createPublicKey, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appendEvent, BOOKKEEPING_RUN_IDS, readRun, scrubSecrets, startRun } from "../../core/event-log.ts";
import { ensureSafeDir, writeTmpThenRename } from "../../core/state-dir.ts";
import type { SqlDb } from "../../core/sqlite.ts";
import { ClientKind, Scope } from "../../protocol/common.ts";
import { fingerprint, generateKeyPair, pairedKeyMatches, type PairedBody } from "./handshake.ts";
import { parseCredential, serializeCredential } from "./credential.ts";
import type { Credential } from "./credential.ts";
import type { KeyBackend } from "./key-store.ts";
import type { HostIdentity } from "./identity.ts";

export const CLIENTS_RUN_ID = "daemon-clients";

BOOKKEEPING_RUN_IDS.add(CLIENTS_RUN_ID);

const TERMINAL_CLIENT_RUN_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "interrupted",
  "done_unverified",
]);

export interface ClientRecord {
  clientId: string;
  name: string;
  kind: ClientKind;
  scopes: Scope[];
  projects: string[];
  publicKey: string;
  createdAt: string;
  actsAsUser?: true;
  maxRuns?: number;
}

export interface PairInput {
  name: string;
  kind: ClientKind;
  scopes: Scope[];
  projects?: string[];
  publicKey: string;
  actsAsUser?: true;
  maxRuns?: number;
}

const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ALL_SCOPES: Scope[] = ["read", "operate", "approve", "admin"];

function checkedPublicKey(publicKey: string): void {
  let raw: Buffer;
  try {
    raw = Buffer.from(publicKey, "base64url");
  } catch {
    throw new Error("invalid client public key");
  }
  if (raw.byteLength !== 32) throw new Error("invalid client public key");
  try {
    createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });
  } catch {
    throw new Error("invalid client public key");
  }
}

function storePath(stateDir: string): string {
  return join(stateDir, "clients.json");
}

export function ensureClientsRun(db: SqlDb): void {
  const row = db.query("SELECT status FROM runs WHERE id = ?").get(CLIENTS_RUN_ID) as unknown as { status: string } | null;
  if (row === null) {
    startRun(db, CLIENTS_RUN_ID, { tier: "direct", profile: "coding" });
    return;
  }
  // Terminal states have no legal outgoing transition, so reopen the run directly.
  if (TERMINAL_CLIENT_RUN_STATUSES.has(row.status)) {
    db.query("UPDATE runs SET status = 'proposed', ended_at = NULL WHERE id = ?").run(CLIENTS_RUN_ID);
  }
}

function damagedFile(target: string, reason: string): Error {
  return new Error(
    `clients.json is damaged: ${target} (${reason}). Restore it from a backup, or move it away and connect your programs again.`,
  );
}

export function readStored(stateDir: string): ClientRecord[] {
  const target = storePath(stateDir);
  if (!existsSync(target)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(target, "utf8"));
  } catch (e) {
    const reason = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").trim() || "invalid JSON";
    throw damagedFile(target, reason);
  }
  if (!Array.isArray(parsed)) throw damagedFile(target, "its contents are not a list");
  for (let i = 0; i < parsed.length; i++) {
    const entry = parsed[i] as unknown;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw damagedFile(target, `entry ${i + 1} is not an object`);
    }
  }
  return parsed as ClientRecord[];
}

export type ClientStoreWriter = (stateDir: string, records: ClientRecord[]) => void;

function writeStored(stateDir: string, records: ClientRecord[]): void {
  ensureSafeDir(stateDir);
  const target = storePath(stateDir);
  const tmp = join(stateDir, `.tmp-clients-${process.pid}-${Date.now()}`);
  writeTmpThenRename(tmp, target, Buffer.from(JSON.stringify(records, null, 2), "utf8"), 0o600);
}

function eventBody(payload: string): PairedBody | null {
  try {
    return JSON.parse(payload) as PairedBody;
  } catch {
    return null;
  }
}

function livePairedBody(db: SqlDb, clientId: string, publicKey: string): PairedBody | null {
  let events: { kind: string; payload: string; seq: number }[];
  try {
    events = readRun(db, CLIENTS_RUN_ID) as unknown as typeof events;
  } catch {
    return null;
  }
  let pairedSeq: number | null = null;
  let paired: PairedBody | null = null;
  for (const e of events) {
    if (e.kind !== "client.paired" && e.kind !== "client.revoked") continue;
    const body = eventBody(e.payload);
    if (!body || body.clientId !== clientId) continue;
    if (e.kind === "client.paired" && pairedKeyMatches(body, publicKey)) {
      pairedSeq = e.seq;
      paired = body;
    } else if (e.kind === "client.revoked" && pairedSeq !== null && e.seq > pairedSeq) {
      return null;
    }
  }
  return paired;
}

function validMaxRuns(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

function projectsMatch(fileProjects: unknown, eventProjects: readonly string[]): fileProjects is string[] {
  if (!Array.isArray(fileProjects) || !fileProjects.every((p) => typeof p === "string")) return false;
  const scrubbed = scrubSecrets(fileProjects) as string[];
  return scrubbed.length === eventProjects.length && scrubbed.every((p, i) => p === eventProjects[i]);
}

function verifiedRecord(record: ClientRecord, body: PairedBody): ClientRecord | null {
  const kind = ClientKind.safeParse(body.kind).success ? (body.kind as ClientKind) : record.kind;
  const parsedScopes = Scope.array().min(1).max(4).safeParse(body.scopes);
  const scopes = parsedScopes.success ? parsedScopes.data : record.scopes;
  const eventProjects =
    Array.isArray(body.projects) && body.projects.every((p) => typeof p === "string") ? (body.projects as string[]) : null;
  if (eventProjects !== null && !projectsMatch(record.projects, eventProjects)) return null;
  const projects = eventProjects !== null ? [...record.projects] : record.projects;
  const createdAt = typeof body.createdAt === "string" && body.createdAt.length > 0 ? body.createdAt : record.createdAt;
  const actsAsUser = kind === "agent" && body.actsAsUser === true && record.actsAsUser === true;
  const maxRuns = actsAsUser ? validMaxRuns(body.maxRuns) : undefined;
  return {
    clientId: record.clientId,
    name: record.name,
    kind,
    scopes,
    projects,
    publicKey: record.publicKey,
    createdAt,
    ...(actsAsUser ? { actsAsUser: true as const } : {}),
    ...(maxRuns !== undefined ? { maxRuns } : {}),
  };
}

export class ClientStore {
  private readonly records = new Map<string, ClientRecord>();
  private readonly stateDir: string;
  private readonly writeFile: ClientStoreWriter;

  private constructor(stateDir: string, records: ClientRecord[], writeFile: ClientStoreWriter) {
    this.stateDir = stateDir;
    this.writeFile = writeFile;
    for (const r of records) this.records.set(r.clientId, r);
  }

  static load(stateDir: string, db: SqlDb, writeFile: ClientStoreWriter = writeStored): { store: ClientStore; rejected: ClientRecord[] } {
    const kept: ClientRecord[] = [];
    const rejected: ClientRecord[] = [];
    for (const r of readStored(stateDir)) {
      const body = livePairedBody(db, r.clientId, r.publicKey);
      const verified = body === null ? null : verifiedRecord(r, body);
      if (verified !== null) kept.push(verified);
      else rejected.push(r);
    }
    return { store: new ClientStore(stateDir, kept, writeFile), rejected };
  }

  static fresh(stateDir: string, writeFile: ClientStoreWriter = writeStored): ClientStore {
    return new ClientStore(stateDir, [], writeFile);
  }

  get(clientId: string): ClientRecord | null {
    return this.records.get(clientId) ?? null;
  }

  list(): ClientRecord[] {
    return [...this.records.values()];
  }

  private byName(name: string): ClientRecord | null {
    for (const r of this.records.values()) {
      if (r.name === name) return r;
    }
    return null;
  }

  pair(db: SqlDb, input: PairInput, program?: string): ClientRecord {
    if (!NAME_RE.test(input.name)) throw new Error(`invalid client name: ${input.name}`);
    const kind = ClientKind.parse(input.kind);
    const scopes = zScopes(input.scopes);
    checkedPublicKey(input.publicKey);
    if (input.actsAsUser !== undefined && input.actsAsUser !== true) throw new Error("actsAsUser must be true when set");
    if (input.actsAsUser === true && kind !== "agent") throw new Error("actsAsUser is only valid for agent clients");
    if (input.maxRuns !== undefined) {
      if (input.actsAsUser !== true) throw new Error("maxRuns is only valid with actsAsUser");
      if (!Number.isInteger(input.maxRuns) || input.maxRuns < 1) throw new Error("maxRuns must be a whole number of 1 or more");
    }
    if (this.byName(input.name)) throw new Error(`duplicate client name: ${input.name}`);
    for (const r of this.records.values()) {
      if (r.publicKey === input.publicKey) throw new Error("duplicate client public key");
    }
    const record: ClientRecord = {
      clientId: randomBytes(8).toString("hex"),
      name: input.name,
      kind,
      scopes,
      projects: input.projects ?? [],
      publicKey: input.publicKey,
      createdAt: new Date().toISOString(),
      ...(input.actsAsUser === true ? { actsAsUser: true as const } : {}),
      ...(input.maxRuns !== undefined ? { maxRuns: input.maxRuns } : {}),
    };
    const next = [...this.list(), record];
    db.transaction(() => {
      ensureClientsRun(db);
      appendEvent(db, CLIENTS_RUN_ID, "client.paired", { ...record, publicKeyFingerprint: fingerprint(record.publicKey), ...(program !== undefined ? { program } : {}) }, { actor: "user" });
      this.writeFile(this.stateDir, next);
    })();
    this.records.set(record.clientId, record);
    return record;
  }

  revoke(db: SqlDb, clientIdOrName: string, program?: string): string {
    const found = this.records.get(clientIdOrName) ?? this.byName(clientIdOrName);
    if (!found) throw new Error(`unknown client: ${clientIdOrName}`);
    const next = this.list().filter((r) => r.clientId !== found.clientId);
    db.transaction(() => {
      ensureClientsRun(db);
      appendEvent(db, CLIENTS_RUN_ID, "client.revoked", { clientId: found.clientId, name: found.name, ...(program !== undefined ? { program } : {}) }, { actor: "user" });
      this.writeFile(this.stateDir, next);
    })();
    this.records.delete(found.clientId);
    return found.clientId;
  }

  rename(db: SqlDb, clientIdOrName: string, newName: string, program?: string): ClientRecord {
    if (!NAME_RE.test(newName)) throw new Error(`invalid client name: ${newName}`);
    const found = this.records.get(clientIdOrName) ?? this.byName(clientIdOrName);
    if (!found) throw new Error(`unknown client: ${clientIdOrName}`);
    const clash = this.byName(newName);
    if (clash && clash.clientId !== found.clientId) throw new Error(`duplicate client name: ${newName}`);
    const oldName = found.name;
    const updated: ClientRecord = { ...found, name: newName };
    const next = this.list().map((r) => (r.clientId === found.clientId ? updated : r));
    db.transaction(() => {
      ensureClientsRun(db);
      appendEvent(
        db,
        CLIENTS_RUN_ID,
        "client.renamed",
        { clientId: found.clientId, oldName, newName, ...(program !== undefined ? { program } : {}) },
        { actor: "user" },
      );
      this.writeFile(this.stateDir, next);
    })();
    this.records.set(found.clientId, updated);
    return updated;
  }
}

function zScopes(scopes: Scope[]): Scope[] {
  const parsed = Scope.array().min(1).max(4).safeParse(scopes);
  if (!parsed.success) throw new Error("invalid client scopes");
  return parsed.data;
}

export async function ensureLocalClient(
  stateDir: string,
  db: SqlDb,
  backend: KeyBackend,
  identity: HostIdentity,
): Promise<Credential> {
  const keyName = `client-${identity.daemonId}`;
  const existing = await backend.get(keyName);
  if (existing !== null) {
    try {
      const cred = parseCredential(existing);
      if (cred.daemonId === identity.daemonId && cred.hostFingerprint === identity.fingerprint) {
        const { store } = ClientStore.load(stateDir, db);
        if (store.get(cred.clientId)) return cred;
      }
    } catch {}
  }
  const { store } = ClientStore.load(stateDir, db);
  let name = "local";
  let suffix = 2;
  while (store.list().some((r) => r.name === name)) {
    name = `local-${suffix}`;
    suffix += 1;
  }
  const kp = generateKeyPair();
  const record = store.pair(db, { name, kind: "human", scopes: [...ALL_SCOPES], publicKey: kp.publicKey });
  const cred = { daemonId: identity.daemonId, clientId: record.clientId, privateKey: kp.privateKey, hostFingerprint: identity.fingerprint };
  await backend.set(keyName, serializeCredential(cred));
  return cred;
}
