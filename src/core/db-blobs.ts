// Write a blob in the same transaction as the event that references it, or a crash can leave a ref without its bytes.
import type { SqlDb as Database } from "./sqlite.ts";
import { containsSecretValue, MAX_BLOB_BYTES, sha256Hex } from "./state-dir.ts";

export interface StoreDbBlobOptions {
  allowBinary?: boolean;
  maxBytes?: number;
}

export function storeDbBlob(db: Database, content: string | Buffer, opts?: StoreDbBlobOptions): string {
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const maxBytes = opts?.maxBytes ?? MAX_BLOB_BYTES;
  if (buf.byteLength > maxBytes) throw new Error(`blob size ${buf.byteLength}B exceeds cap ${maxBytes}B`);
  if (!opts?.allowBinary) {
    if (buf.includes(0)) throw new Error("blob store refused binary content: NUL byte detected");
    if (containsSecretValue(buf.toString("utf8"))) throw new Error("blob store refused content matching secret value pattern");
  }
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
