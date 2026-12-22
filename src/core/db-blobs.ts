// Write a blob in the same transaction as the event that references it, or a crash can leave a ref without its bytes.
import type { SqlDb as Database } from "./sqlite.ts";
import { containsSecretValue, MAX_BLOB_BYTES, sha256Hex } from "./state-dir.ts";

export interface StoreDbBlobOptions {
  allowBinary?: boolean;
  maxBytes?: number;
}

const OPAQUE_HEX_KEYS = ["signature", "redactedData", "thoughtSignature"] as const;
const HEX_EVEN_RE = /^(?:[0-9a-fA-F]{2})+$/;

// Provider-opaque reasoning fields are hex-encoded on disk; scanning them risks false hits that break replay.
function maskOpaqueHexFields(text: string): string {
  if (!text.includes('"opaqueHex"')) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (parsed === null || typeof parsed !== "object" || (parsed as Record<string, unknown>).kind !== "assistant") {
    return text;
  }
  const reasoning = (parsed as { reasoning?: unknown }).reasoning;
  if (!Array.isArray(reasoning)) return text;
  let changed = false;
  for (const block of reasoning) {
    if (block === null || typeof block !== "object") continue;
    const hex = (block as { opaqueHex?: unknown }).opaqueHex;
    if (hex === null || typeof hex !== "object" || Array.isArray(hex)) continue;
    const rec = hex as Record<string, unknown>;
    for (const key of OPAQUE_HEX_KEYS) {
      const v = rec[key];
      if (typeof v === "string" && (v.length === 0 || HEX_EVEN_RE.test(v))) {
        rec[key] = "";
        changed = true;
      }
    }
  }
  return changed ? JSON.stringify(parsed) : text;
}

export function storeDbBlob(db: Database, content: string | Buffer, opts?: StoreDbBlobOptions): string {
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const maxBytes = opts?.maxBytes ?? MAX_BLOB_BYTES;
  if (buf.byteLength > maxBytes) throw new Error(`blob size ${buf.byteLength}B exceeds cap ${maxBytes}B`);
  if (!opts?.allowBinary) {
    if (buf.includes(0)) throw new Error("blob store refused binary content: NUL byte detected");
    if (containsSecretValue(maskOpaqueHexFields(buf.toString("utf8")))) {
      throw new Error("blob store refused content matching secret value pattern");
    }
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
