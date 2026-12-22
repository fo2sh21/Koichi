import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readDbBlob } from "../../core/db-blobs.ts";
import { scrubSecrets } from "../../core/event-log.ts";
import { sessionTurnRuns } from "../../core/session-projections.ts";
import type { SqlDb } from "../../core/sqlite.ts";
import { existingStateSubdir, readBlob, readManifest, sha256Hex } from "../../core/state-dir.ts";
import { hasObject, readObject, type ObjectKind } from "../../core/store/packs.ts";
import { parseTree } from "../../core/store/tree.ts";
import { collectRefs, danglingRunLinks, identityRemap, replaceHashes, rewriteValue } from "./rewrite.ts";
import { writeZip } from "./zip.ts";

export const BUNDLE_FORMAT = "koichi-session-bundle";
export const BUNDLE_VERSION = 1;
export const BUNDLE_MAX_BYTES = 1024 * 1024 * 1024;
export const BUNDLE_FILES = ["session.json", "objects.bin", "manifests.json", "dbblobs.json"] as const;
const LIVE_STATUSES = new Set(["approved", "running", "paused"]);

export type Row = Record<string, unknown>;

export interface SessionRows {
  runs: Row[];
  budgets: Row[];
  events: Row[];
  checkpoints: Row[];
}

export interface BundleManifest {
  format: string;
  version: number;
  sessionId: string;
  projectRoot: string;
  exportedAt: string;
  files: Record<string, string>;
  objects: [string, ObjectKind, number, number][];
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(", ");
}

function sessionRows(db: SqlDb, sessionId: string): { root: string; rows: SessionRows } {
  const s = db.query("SELECT project_root, deleted FROM proj_sessions WHERE run_id = ?").get(sessionId) as { project_root: string; deleted: number } | null;
  if (!s || s.deleted) throw new Error(`unknown session: ${sessionId}`);
  const runIds = [sessionId, ...sessionTurnRuns(db, sessionId).map((t) => t.runId)];
  const ph = placeholders(runIds.length);
  const runs = db.query(`SELECT * FROM runs WHERE id IN (${ph}) ORDER BY created_at, id`).all(...runIds) as Row[];
  const open = runs.filter((r) => r["id"] !== sessionId && LIVE_STATUSES.has(String(r["status"])));
  if (open.length > 0) throw new Error(`session has a turn still running (${String(open[0]!["status"])}): ${String(open[0]!["id"])}; finish or cancel it first`);
  return {
    root: s.project_root,
    rows: {
      runs,
      budgets: db.query(`SELECT * FROM budgets WHERE run_id IN (${ph})`).all(...runIds) as Row[],
      events: db.query(`SELECT * FROM events WHERE run_id IN (${ph}) ORDER BY id`).all(...runIds) as Row[],
      checkpoints: db.query(`SELECT * FROM checkpoints WHERE run_id IN (${ph}) ORDER BY id`).all(...runIds) as Row[],
    },
  };
}

function isManifest(stateDir: string, ref: string): boolean {
  const dir = existingStateSubdir(stateDir, "manifests");
  return dir !== null && existsSync(join(dir, ref));
}

function looseBlob(stateDir: string, ref: string): Buffer | null {
  const dir = existingStateSubdir(stateDir, "blobs");
  if (dir === null || !existsSync(join(dir, ref))) return null;
  return readBlob(stateDir, ref);
}

export function isText(buf: Buffer): boolean {
  return !buf.includes(0) && Buffer.from(buf.toString("utf8"), "utf8").equals(buf);
}

// Binary blobs (images) pass through untouched; a scrubbed text blob gets a new hash, and so does every text blob naming it.
function scrubDbBlobs(raw: ReadonlyMap<string, Buffer>): { blobs: Map<string, Buffer>; rehashed: Map<string, string> } {
  const blobs = new Map<string, Buffer>();
  const texts = new Map<string, string>();
  for (const [h, buf] of raw) {
    if (isText(buf)) texts.set(h, String(scrubSecrets(buf.toString("utf8"))));
    else blobs.set(h, buf);
  }
  const rehashed = new Map<string, string>();
  for (let pass = 0; pass <= texts.size; pass++) {
    let moved = false;
    for (const [h, text] of texts) {
      let out = text;
      if (rehashed.size > 0) {
        try {
          const r = replaceHashes(JSON.parse(text), rehashed);
          if (r.changed) out = JSON.stringify(r.value);
        } catch {}
      }
      texts.set(h, out);
      const nh = sha256Hex(out);
      if (nh !== h && rehashed.get(h) !== nh) {
        rehashed.set(h, nh);
        moved = true;
      }
    }
    if (!moved) break;
  }
  for (const text of texts.values()) blobs.set(sha256Hex(text), Buffer.from(text, "utf8"));
  return { blobs, rehashed };
}

export function danglingRefs(rows: SessionRows): string[] {
  const r = identityRemap(new Set(rows.events.map((e) => Number(e["id"]))), new Set(rows.checkpoints.map((c) => Number(c["id"]))));
  const runIds = new Set(rows.runs.map((x) => String(x["id"])));
  for (const e of rows.events) {
    const payload = JSON.parse(String(e["payload"]));
    rewriteValue(payload, r);
    r.dangling.push(...danglingRunLinks(String(e["kind"]), payload, runIds));
    if (e["parent_id"] !== null && !r.events.has(Number(e["parent_id"]))) r.dangling.push(`parent_id=${String(e["parent_id"])}`);
  }
  for (const run of rows.runs) {
    if (run["parent_run_id"] !== null && !runIds.has(String(run["parent_run_id"]))) r.dangling.push(`parent_run_id=${String(run["parent_run_id"])}`);
    if (run["fork_event_id"] !== null && !r.events.has(Number(run["fork_event_id"]))) r.dangling.push(`fork_event_id=${String(run["fork_event_id"])}`);
  }
  for (const c of rows.checkpoints) {
    if (c["parent_checkpoint_id"] !== null && !r.ckpts.has(Number(c["parent_checkpoint_id"]))) r.dangling.push(`parent_checkpoint_id=${String(c["parent_checkpoint_id"])}`);
  }
  return r.dangling;
}

export function buildSessionBundle(db: SqlDb, stateDir: string, sessionId: string): { zip: Buffer; manifest: BundleManifest } {
  const { root, rows } = sessionRows(db, sessionId);
  const dangling = danglingRefs(rows);
  if (dangling.length > 0) throw new Error(`session refers to rows outside it (${dangling.slice(0, 5).join(", ")}); export refused`);

  const payloads = rows.events.map((e) => scrubSecrets(JSON.parse(String(e["payload"]))));
  const refs = new Set<string>();
  for (const p of payloads) collectRefs(p, refs);
  const manifests: Record<string, string> = {};
  const dbRaw = new Map<string, Buffer>();
  const objects = new Map<string, { kind: ObjectKind; data: Buffer }>();
  for (const c of rows.checkpoints) {
    if (c["expired_at"] !== null || typeof c["tree_ref"] !== "string") continue;
    if (!hasObject(stateDir, c["tree_ref"])) throw new Error(`checkpoint ${String(c["id"])} tree is missing from the store: ${c["tree_ref"]}`);
    refs.add(c["tree_ref"]);
  }
  const queue = [...refs];
  const seen = new Set<string>();
  const enqueue = (more: Set<string>) => {
    for (const h of more) if (!seen.has(h)) queue.push(h);
  };
  while (queue.length > 0) {
    const h = queue.pop()!;
    if (seen.has(h)) continue;
    seen.add(h);
    if (isManifest(stateDir, h)) {
      const value = readManifest<unknown>(stateDir, h);
      manifests[h] = JSON.stringify(value);
      const more = new Set<string>();
      collectRefs(value, more);
      enqueue(more);
    } else if (db.query("SELECT 1 FROM blob_store WHERE hash = ?").get(h)) {
      const buf = readDbBlob(db, h);
      dbRaw.set(h, buf);
      if (!isText(buf)) continue;
      const more = new Set<string>();
      try {
        collectRefs(JSON.parse(buf.toString("utf8")), more);
      } catch {}
      enqueue(more);
    } else if (hasObject(stateDir, h)) {
      const obj = readObject(stateDir, h);
      objects.set(h, obj);
      if (obj.kind === "tree") {
        for (const e of parseTree(obj.data)) if ((e.kind === "f" || e.kind === "t") && e.hash !== null && !seen.has(e.hash)) queue.push(e.hash);
      }
    } else {
      const data = looseBlob(stateDir, h);
      if (data !== null) objects.set(h, { kind: "blob", data });
    }
  }

  const { blobs: dbBlobs, rehashed } = scrubDbBlobs(dbRaw);
  const events = rows.events.map((e, i) => ({ ...e, payload: JSON.stringify(replaceHashes(payloads[i], rehashed).value) }));
  const index: BundleManifest["objects"] = [];
  const parts: Buffer[] = [];
  let offset = 0;
  for (const [hash, o] of objects) {
    index.push([hash, o.kind, offset, o.data.length]);
    parts.push(o.data);
    offset += o.data.length;
    if (offset > BUNDLE_MAX_BYTES) throw new Error(`bundle would exceed ${BUNDLE_MAX_BYTES} bytes`);
  }
  const files: Record<(typeof BUNDLE_FILES)[number], Buffer> = {
    "session.json": Buffer.from(JSON.stringify({ ...rows, events }), "utf8"),
    "objects.bin": Buffer.concat(parts),
    "manifests.json": Buffer.from(JSON.stringify(manifests), "utf8"),
    "dbblobs.json": Buffer.from(JSON.stringify(Object.fromEntries([...dbBlobs].map(([h, b]) => [h, b.toString("base64")]))), "utf8"),
  };
  const manifest: BundleManifest = {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    sessionId,
    projectRoot: root,
    exportedAt: new Date().toISOString(),
    files: Object.fromEntries(BUNDLE_FILES.map((n) => [n, sha256Hex(files[n])])),
    objects: index,
  };
  const zip = writeZip([
    { name: "bundle.json", data: Buffer.from(JSON.stringify(manifest), "utf8") },
    ...BUNDLE_FILES.map((name) => ({ name, data: files[name] })),
  ]);
  return { zip, manifest };
}

export function readBundleFile(file: string): Buffer {
  const st = statSync(file);
  if (!st.isFile()) throw new Error(`not a file: ${file}`);
  if (st.size > BUNDLE_MAX_BYTES * 2) throw new Error(`bundle is larger than ${BUNDLE_MAX_BYTES * 2} bytes`);
  return readFileSync(file);
}
