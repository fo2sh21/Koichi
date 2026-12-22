import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readDbBlob } from "../../core/db-blobs.ts";
import { isSecretKeyName, scrubSecrets } from "../../core/event-log.ts";
import { scrubSecretValuesOnlyWithFlag, scrubStringWithFlag } from "../../core/scrub.ts";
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

const OPAQUE_HEX_KEYS = ["signature", "redactedData", "thoughtSignature"] as const;

function scrubDbBlobText(raw: string): string {
  if (!raw.includes('"opaqueHex"')) return String(scrubSecrets(raw));
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return String(scrubSecrets(raw));
  }
  if (parsed === null || typeof parsed !== "object" || (parsed as Record<string, unknown>).kind !== "assistant") {
    return String(scrubSecrets(raw));
  }
  const reasoning = (parsed as { reasoning?: unknown }).reasoning;
  if (!Array.isArray(reasoning)) return String(scrubSecrets(raw));
  const saved: { idx: number; key: (typeof OPAQUE_HEX_KEYS)[number]; val: string }[] = [];
  for (let i = 0; i < reasoning.length; i++) {
    const block = reasoning[i];
    if (block === null || typeof block !== "object") continue;
    const hex = (block as { opaqueHex?: unknown }).opaqueHex;
    if (hex === null || typeof hex !== "object" || Array.isArray(hex)) continue;
    const rec = hex as Record<string, unknown>;
    for (const key of OPAQUE_HEX_KEYS) {
      const v = rec[key];
      if (typeof v === "string" && (v.length === 0 || /^(?:[0-9a-fA-F]{2})+$/.test(v))) {
        saved.push({ idx: i, key, val: v });
        rec[key] = "";
      }
    }
  }
  if (saved.length === 0) return String(scrubSecrets(raw));
  const scrubbedText = String(scrubSecrets(JSON.stringify(parsed)));
  try {
    const out = JSON.parse(scrubbedText) as { reasoning?: unknown[] };
    if (Array.isArray(out.reasoning)) {
      for (const s of saved) {
        const block = out.reasoning[s.idx] as { opaqueHex?: Record<string, unknown> } | undefined;
        if (block?.opaqueHex) block.opaqueHex[s.key] = s.val;
      }
      const restored = JSON.stringify(out);
      // Keep original bytes when nothing outside opaqueHex changed so the blob hash stays stable.
      return restored === raw ? raw : restored;
    }
  } catch {}
  return scrubbedText;
}

function scrubManifestValue(value: unknown, key?: string): unknown {
  // Keep projectRootReal verbatim so bundle import can remap old roots on restore.
  if (key === "projectRootReal" && typeof value === "string") return value;
  if (typeof value === "string") return scrubStringWithFlag(value).out;
  if (Array.isArray(value)) return value.map((item) => scrubManifestValue(item));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      let nk = scrubSecretValuesOnlyWithFlag(k).out;
      if (Object.prototype.hasOwnProperty.call(out, nk)) {
        let n = 2;
        while (Object.prototype.hasOwnProperty.call(out, `${nk}__${n}`)) n++;
        nk = `${nk}__${n}`;
      }
      if ((isSecretKeyName(nk) || isSecretKeyName(k)) && typeof v === "string") {
        out[nk] = "[REDACTED]";
      } else if (k === "projectRootReal" && typeof v === "string") {
        out[nk] = v;
      } else {
        out[nk] = scrubManifestValue(v, k);
      }
    }
    return out;
  }
  return value;
}

// Binary blobs (images) pass through untouched; a scrubbed text blob gets a new hash, and so does every text blob naming it.
function scrubDbBlobs(raw: ReadonlyMap<string, Buffer>): { blobs: Map<string, Buffer>; rehashed: Map<string, string> } {
  const blobs = new Map<string, Buffer>();
  const texts = new Map<string, string>();
  for (const [h, buf] of raw) {
    if (isText(buf)) texts.set(h, scrubDbBlobText(buf.toString("utf8")));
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
  const scrubbedManifests: Record<string, string> = {};
  for (const [h, rawText] of Object.entries(manifests)) {
    let text = rawText;
    try {
      const parsed = JSON.parse(rawText);
      const scrubbed = scrubManifestValue(parsed);
      const replaced = replaceHashes(scrubbed, rehashed).value;
      const candidate = JSON.stringify(replaced);
      if (candidate !== rawText) text = candidate;
    } catch {
      text = String(scrubSecrets(rawText));
    }
    const nh = sha256Hex(Buffer.from(text, "utf8"));
    scrubbedManifests[nh] = text;
    if (nh !== h) rehashed.set(h, nh);
  }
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
    "manifests.json": Buffer.from(JSON.stringify(scrubbedManifests), "utf8"),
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
