/**
 * Content-addressed blobs inside the event database (decision 2026-11-17). A blob is written in the
 * same transaction as the event that references it, so a crash never leaves a ref without its bytes.
 * Same checks and ref format as the state-dir store: sha256 hex of the bytes.
 */
import type { SqlDb as Database } from "./sqlite.ts";
import { containsSecretValue, MAX_BLOB_BYTES, sha256Hex } from "./state-dir.ts";

export function storeDbBlob(db: Database, content: string | Buffer): string {
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  if (buf.byteLength > MAX_BLOB_BYTES) throw new Error(`blob size ${buf.byteLength}B exceeds cap ${MAX_BLOB_BYTES}B`);
  if (buf.includes(0)) throw new Error("blob store refused binary content: NUL byte detected");
  if (containsSecretValue(buf.toString("utf8"))) throw new Error("blob store refused content matching secret value pattern");
  const hash = sha256Hex(buf);
  db.query("INSERT OR IGNORE INTO blob_store (hash, bytes) VALUES (?, ?)").run(hash, buf);
  return hash;
}

export function readDbBlob(db: Database, ref: string): Buffer {
  if (!/^[0-9a-f]{64}$/.test(ref)) throw new Error(`invalid blobRef: ${ref}`);
  const row = db.query("SELECT bytes FROM blob_store WHERE hash = ?").get(ref) as { bytes: Uint8Array } | null | undefined;
  if (!row) throw new Error(`blob not found: ${ref}`);
  const buf = Buffer.from(row.bytes);
  if (sha256Hex(buf) !== ref) throw new Error(`blob content does not match its ref: ${ref}`);
  return buf;
}
