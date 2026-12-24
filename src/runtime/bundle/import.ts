import { existsSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { appendEvent, withEventTransaction } from "../../core/event-log.ts";
import { rebuildRunProjections } from "../../core/projections.ts";
import type { SqlDb } from "../../core/sqlite.ts";
import { sha256Hex, writeManifest } from "../../core/state-dir.ts";
import { hasObject, readObject, rebuildPackIndex, writePack, type ObjectKind, type PackObject } from "../../core/store/packs.ts";
import { parseTree } from "../../core/store/tree.ts";
import { acquireStoreShared } from "../../core/store/store-lease.ts";
import { revokeGrant } from "../../gateway/grants.ts";
import { BUNDLE_FILES, BUNDLE_FORMAT, BUNDLE_VERSION, danglingRefs, isText, type BundleManifest, type Row, type SessionRows } from "./export.ts";
import { collectRefs, HEX64, PRE_RESTORE, rewriteValue, type Remap } from "./rewrite.ts";
import { assertTreeDepth } from "./tree-depth.ts";
import { readZip } from "./zip.ts";

export interface ImportResult {
  sessionId: string;
  projectRoot: string;
  events: number;
  checkpoints: { from: number; to: number }[];
  objects: number;
  grantsRevoked: number;
}

function parseJson<T>(buf: Buffer | undefined, name: string): T {
  if (buf === undefined) throw new Error(`bundle is missing ${name}`);
  try {
    return JSON.parse(buf.toString("utf8")) as T;
  } catch {
    throw new Error(`bundle ${name} is not valid JSON`);
  }
}

function verifyEntries(zip: Map<string, Buffer>): BundleManifest {
  const m = parseJson<BundleManifest>(zip.get("bundle.json"), "bundle.json");
  if (m.format !== BUNDLE_FORMAT) throw new Error("not a koichi session bundle");
  if (m.version !== BUNDLE_VERSION) throw new Error(`unsupported bundle version ${String(m.version)}`);
  if (typeof m.sessionId !== "string" || typeof m.projectRoot !== "string" || !Array.isArray(m.objects)) throw new Error("bundle.json is malformed");
  const expected = new Set<string>(["bundle.json", ...BUNDLE_FILES]);
  for (const name of zip.keys()) if (!expected.has(name)) throw new Error(`unexpected bundle entry: ${name}`);
  for (const name of BUNDLE_FILES) {
    const data = zip.get(name);
    if (data === undefined) throw new Error(`bundle is missing ${name}`);
    if (sha256Hex(data) !== m.files?.[name]) throw new Error(`hash mismatch for ${name}`);
  }
  return m;
}

function verifyObjects(m: BundleManifest, bin: Buffer): Map<string, PackObject> {
  const out = new Map<string, PackObject>();
  for (const o of m.objects) {
    const [hash, kind, off, len] = o;
    if (!HEX64.test(String(hash)) || (kind !== "blob" && kind !== "tree")) throw new Error("bundle object index is malformed");
    if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || off < 0 || len < 0 || off + len > bin.length) throw new Error(`object ${hash} is out of bounds`);
    const data = bin.subarray(off, off + len);
    if (sha256Hex(data) !== hash) throw new Error(`hash mismatch for object ${hash}`);
    if (kind === "tree") parseTree(data);
    out.set(hash, { hash, kind: kind as ObjectKind, data });
  }
  return out;
}

function verifyClosure(objects: Map<string, PackObject>, rows: SessionRows, stateDir: string): void {
  const have = (h: string) => objects.has(h) || hasObject(stateDir, h);
  const isTree = (h: string) => (objects.get(h)?.kind ?? (hasObject(stateDir, h) ? readObject(stateDir, h).kind : null)) === "tree";
  for (const c of rows.checkpoints) {
    if (c["expired_at"] !== null || typeof c["tree_ref"] !== "string") continue;
    if (!have(c["tree_ref"])) throw new Error(`bundle is missing the tree of checkpoint ${String(c["id"])}`);
    if (!isTree(c["tree_ref"])) throw new Error(`the tree of checkpoint ${String(c["id"])} is not a tree object`);
  }
  for (const o of objects.values()) {
    if (o.kind !== "tree") continue;
    for (const e of parseTree(o.data)) {
      if ((e.kind === "f" || e.kind === "t") && e.hash !== null && !have(e.hash)) throw new Error(`bundle tree ${o.hash} refers to a missing object ${e.hash}`);
      if (e.kind === "t" && e.hash !== null && !isTree(e.hash)) throw new Error(`bundle tree ${o.hash} has a folder that is not a tree object`);
    }
  }
  assertTreeDepth(objects);
}

const LIVE_STATUSES = new Set(["approved", "running", "paused"]);

function verifyRows(rows: SessionRows, sessionId: string): void {
  for (const k of ["runs", "budgets", "events", "checkpoints"] as const) if (!Array.isArray(rows[k])) throw new Error(`session.json has no ${k}`);
  if (!rows.runs.some((r) => r["id"] === sessionId)) throw new Error("session.json does not contain the session run");
  const runIds = new Set(rows.runs.map((r) => String(r["id"])));
  for (const r of rows.runs) if (r["id"] !== sessionId && LIVE_STATUSES.has(String(r["status"]))) throw new Error(`bundle has a run that is still ${String(r["status"])}: ${String(r["id"])}`);
  for (const x of [...rows.budgets, ...rows.events, ...rows.checkpoints]) {
    if (!runIds.has(String(x["run_id"]))) throw new Error(`bundle row belongs to a run outside the session: ${String(x["run_id"])}`);
  }
  for (const e of rows.events) {
    if (!Number.isSafeInteger(e["id"]) || typeof e["kind"] !== "string" || typeof e["payload"] !== "string") throw new Error("session.json has a malformed event");
    if (e["kind"].startsWith("client.")) throw new Error(`bundle has a ${e["kind"]} event, which no session carries`);
    const sid = (JSON.parse(e["payload"]) as { sessionId?: unknown }).sessionId;
    if (sid !== undefined && sid !== sessionId) throw new Error(`bundle event ${String(e["id"])} names another session`);
  }
  for (const c of rows.checkpoints) if (!Number.isSafeInteger(c["id"]) || !Number.isSafeInteger(c["event_id"])) throw new Error("session.json has a malformed checkpoint");
  const dangling = danglingRefs(rows);
  if (dangling.length > 0) throw new Error(`bundle refers to rows outside it (${dangling.slice(0, 5).join(", ")})`);
}

function nextId(db: SqlDb, table: "events" | "checkpoints"): number {
  const seq = db.query("SELECT seq FROM sqlite_sequence WHERE name = ?").get(table) as { seq: number } | null;
  const max = db.query(`SELECT COALESCE(MAX(id), 0) AS m FROM ${table}`).get() as { m: number };
  return Math.max(seq?.seq ?? 0, max.m) + 1;
}

function insertRow(db: SqlDb, table: string, row: Row, cols: readonly string[]): void {
  const use = cols.filter((c) => c in row);
  db.query(`INSERT INTO ${table} (${use.join(", ")}) VALUES (${use.map(() => "?").join(", ")})`).run(...(use.map((c) => row[c]) as never[]));
}

function columns(db: SqlDb, table: string): string[] {
  return (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
}

function minOf(xs: readonly number[]): number {
  let m = Infinity;
  for (const x of xs) if (x < m) m = x;
  return m;
}

function checkDbBlobClosure(db: SqlDb, stateDir: string, ids: readonly string[], dbBlobs: ReadonlyMap<string, Buffer>): void {
  const known = (h: string) => db.query("SELECT 1 FROM blob_store WHERE hash = ?").get(h) !== null || hasObject(stateDir, h);
  const rows = db.query(`SELECT blob_ref FROM proj_transcript WHERE run_id IN (${ids.map(() => "?").join(", ")})`).all(...ids) as { blob_ref: string }[];
  for (const r of rows) if (!known(r.blob_ref)) throw new Error(`bundle transcript names a missing blob ${r.blob_ref}`);
  for (const [h, buf] of dbBlobs) {
    if (!isText(buf)) continue;
    const refs = new Set<string>();
    try {
      collectRefs(JSON.parse(buf.toString("utf8")), refs);
    } catch {}
    for (const ref of refs) if (!known(ref)) throw new Error(`bundle blob ${h} names a missing blob ${ref}`);
  }
}

// Imported ledger entries keep their text and retirement state, never the source machine's confirmation.
function stripImportedConfirmation(kind: string, payload: unknown): unknown {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const obj = payload as Record<string, unknown>;
  if (kind === "constraint.added" || kind === "constraint.proposed") {
    if (!("confirmed" in obj)) return payload;
    const { confirmed: _, ...rest } = obj;
    return rest;
  }
  if (kind === "constraint.confirmed") return { ...obj, by: "import" };
  return payload;
}

// Reviewer verdicts cached on another machine must not approve calls here.
function voidCachedReviews(db: SqlDb, rows: SessionRows, sessionId: string): void {
  for (const e of rows.events) {
    if (e["kind"] !== "approval.reviewed") continue;
    const p = JSON.parse(String(e["payload"])) as { verdict?: unknown; callHash?: unknown };
    if (p.verdict !== "allow" || typeof p.callHash !== "string") continue;
    appendEvent(
      db as never,
      String(e["run_id"]),
      "approval.reviewed",
      { sessionId, callHash: p.callHash, verdict: "ask", reason: "imported from a session bundle", reviewerModel: "none" },
      { actor: "kernel" },
    );
  }
}

function sortRuns(runs: Row[]): Row[] {
  const out: Row[] = [];
  const done = new Set<string>();
  let pending = [...runs];
  while (pending.length > 0) {
    const ready = pending.filter((r) => r["parent_run_id"] === null || done.has(String(r["parent_run_id"])));
    if (ready.length === 0) throw new Error("bundle runs have a parent cycle");
    for (const r of ready) {
      out.push(r);
      done.add(String(r["id"]));
    }
    pending = pending.filter((r) => !done.has(String(r["id"])));
  }
  return out;
}

export function importSessionBundle(db: SqlDb, stateDir: string, buf: Buffer, opts: { projectRoot?: string } = {}): ImportResult {
  const zip = readZip(buf, 16);
  const m = verifyEntries(zip);
  const rows = parseJson<SessionRows>(zip.get("session.json"), "session.json");
  verifyRows(rows, m.sessionId);
  const objects = verifyObjects(m, zip.get("objects.bin")!);
  const manifests = parseJson<Record<string, string>>(zip.get("manifests.json"), "manifests.json");
  for (const [h, text] of Object.entries(manifests)) {
    if (sha256Hex(Buffer.from(text, "utf8")) !== h) throw new Error(`hash mismatch for manifest ${h}`);
  }
  const dbBlobs = new Map<string, Buffer>();
  for (const [h, b64] of Object.entries(parseJson<Record<string, string>>(zip.get("dbblobs.json"), "dbblobs.json"))) {
    const data = Buffer.from(b64, "base64");
    if (sha256Hex(data) !== h) throw new Error(`hash mismatch for blob ${h}`);
    dbBlobs.set(h, data);
  }
  verifyClosure(objects, rows, stateDir);
  const ids = rows.runs.map((r) => String(r["id"]));
  const taken = ids.filter((id) => db.query("SELECT 1 FROM runs WHERE id = ?").get(id));
  if (taken.length > 0) throw new Error(`this database already has run ${taken[0]}; the session was imported before`);

  const target = opts.projectRoot === undefined ? null : existsSync(opts.projectRoot) ? realpathSync(opts.projectRoot) : resolve(opts.projectRoot);
  const oldRoots = new Set<string>([m.projectRoot]);
  for (const text of Object.values(manifests)) {
    const r = (JSON.parse(text) as { projectRootReal?: unknown }).projectRootReal;
    if (typeof r === "string") oldRoots.add(r);
  }
  const eventIds = rows.events.map((e) => Number(e["id"]));
  const ckptIds = rows.checkpoints.map((c) => Number(c["id"]));
  const hashes = new Map<string, string>();
  const remap: Remap = {
    eventDelta: eventIds.length === 0 ? 0 : nextId(db, "events") - minOf(eventIds),
    ckptDelta: ckptIds.length === 0 ? 0 : nextId(db, "checkpoints") - minOf(ckptIds),
    events: new Set(eventIds),
    ckpts: new Set(ckptIds),
    hashes,
    roots: [...oldRoots].sort((a, b) => b.length - a.length),
    newRoot: target,
    dangling: [],
  };

  const lease = acquireStoreShared(stateDir);
  const written: string[] = [];
  let importedEvents = 0;
  try {
    return commit();
  } catch (e) {
    for (const f of written) rmSync(f, { force: true });
    if (written.length > 0) {
      try {
        rebuildPackIndex(stateDir);
      } catch {}
    }
    throw e;
  } finally {
    lease.release();
  }

  function commit(): ImportResult {
  const stateRoot = resolve(stateDir);
  for (const kind of ["blob", "tree"] as const) {
    const id = writePack(stateDir, kind, [...objects.values()].filter((o) => o.kind === kind));
    if (id !== null) written.push(join(stateRoot, "objects", "packs", `${id}.pack`));
  }
  for (const [h, text] of Object.entries(manifests)) {
    const value = rewriteValue(JSON.parse(text), remap);
    const file = join(stateRoot, "manifests", sha256Hex(Buffer.from(JSON.stringify(value), "utf8")));
    const existed = existsSync(file);
    hashes.set(h, writeManifest(stateDir, value));
    if (!existed) written.push(file);
  }

  const shift = (v: unknown, d: number) => (v === null || v === undefined ? null : Number(v) + d);
  let grantsRevoked = 0;
  withEventTransaction(db as never, () => {
    for (const [h, data] of dbBlobs) db.query("INSERT OR IGNORE INTO blob_store (hash, bytes) VALUES (?, ?)").run(h, data);
    const runCols = columns(db, "runs");
    for (const r of sortRuns(rows.runs)) insertRow(db, "runs", { ...r, fork_event_id: shift(r["fork_event_id"], remap.eventDelta) }, runCols);
    const budgetCols = columns(db, "budgets");
    for (const b of rows.budgets) insertRow(db, "budgets", b, budgetCols);
    const eventCols = columns(db, "events");
    for (const e of rows.events) {
      // Imported instruction hashes describe another machine's files and would hide local AGENTS.md changes.
      if (e["kind"] === "ledger.instruction_hashes") continue;
      const rewritten = rewriteValue(JSON.parse(String(e["payload"])), remap);
      const payload = JSON.stringify(stripImportedConfirmation(String(e["kind"]), rewritten));
      insertRow(db, "events", { ...e, id: Number(e["id"]) + remap.eventDelta, parent_id: shift(e["parent_id"], remap.eventDelta), payload }, eventCols);
      importedEvents++;
    }
    const ckptCols = columns(db, "checkpoints");
    for (const c of rows.checkpoints) {
      const pre = PRE_RESTORE.exec(String(c["label"]));
      insertRow(
        db,
        "checkpoints",
        {
          ...c,
          id: Number(c["id"]) + remap.ckptDelta,
          event_id: Number(c["event_id"]) + remap.eventDelta,
          parent_checkpoint_id: shift(c["parent_checkpoint_id"], remap.ckptDelta),
          label: pre ? `PRE_RESTORE_${Number(pre[1]) + remap.ckptDelta}` : c["label"],
        },
        ckptCols,
      );
    }
    for (const id of ids) rebuildRunProjections(db as never, id);
    checkDbBlobClosure(db, stateDir, ids, dbBlobs);
    voidCachedReviews(db, rows, m.sessionId);
    const grants = db
      .query(`SELECT event_id, run_id FROM proj_grants WHERE kind = 'grant' AND revoked = 0 AND used = 0 AND run_id IN (${ids.map(() => "?").join(", ")})`)
      .all(...ids) as { event_id: number; run_id: string }[];
    // Permissions granted on another machine confer nothing here.
    for (const g of grants) revokeGrant(db as never, g.run_id, g.event_id, "user");
    grantsRevoked = grants.length;
    const allowAll = db
      .query(`SELECT run_id FROM proj_policy WHERE always_allow = 1 AND run_id IN (${ids.map(() => "?").join(", ")})`)
      .all(...ids) as { run_id: string }[];
    // A yes given elsewhere must not run anything on this machine.
    const holds = db.query(`SELECT 1 AS x FROM events WHERE kind = 'action.held' AND run_id IN (${ids.map(() => "?").join(", ")}) LIMIT 1`).get(...ids);
    if (holds) appendEvent(db as never, m.sessionId, "held.cleared", { reason: "imported from a session bundle" }, { actor: "kernel" });
    for (const a of allowAll) appendEvent(db as never, a.run_id, "policy.always_allow_changed", { enabled: false, reason: "imported from a session bundle" }, { actor: "kernel" });
    const mode = db.query("SELECT mode FROM proj_sessions WHERE run_id = ?").get(m.sessionId) as { mode: string } | null;
    if (mode && mode.mode !== "build") appendEvent(db as never, m.sessionId, "session.mode_changed", { mode: "build" }, { actor: "kernel" });
  });
  const root = (db.query("SELECT project_root FROM proj_sessions WHERE run_id = ?").get(m.sessionId) as { project_root: string } | null)?.project_root ?? m.projectRoot;
  return {
    sessionId: m.sessionId,
    projectRoot: root,
    events: importedEvents,
    checkpoints: ckptIds.map((id) => ({ from: id, to: id + remap.ckptDelta })),
    objects: objects.size,
    grantsRevoked,
  };
  }
}
