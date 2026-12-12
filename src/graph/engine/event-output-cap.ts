import { storeDbBlob } from "../../core/db-blobs.ts";
import { scrubSecrets } from "../../core/event-log.ts";
import type { SqlDb } from "../../core/sqlite.ts";

export const EVENT_OUTPUT_CAP = 200_000;

function jsonText(value: unknown): string | null {
  try {
    const text = JSON.stringify(
      value ?? null,
      (_k, v) => (typeof v === "bigint" ? `bigint:${String(v)}` : v) as unknown,
    );
    return typeof text === "string" ? text : "null";
  } catch {
    return null;
  }
}

function byteLength(value: unknown): number {
  const text = jsonText(value);
  return text === null ? EVENT_OUTPUT_CAP + 1 : Buffer.byteLength(text, "utf8");
}

function marker(droppedBytes: number, ref: string | null): string {
  return ref === null
    ? `\n[… ${droppedBytes} bytes dropped; full output not stored]\n`
    : `\n[… ${droppedBytes} bytes dropped; full output in blob ${ref}]\n`;
}

function shrinkString(s: string, ref: string | null, budget: number): string {
  const chars = Array.from(s);
  const totalBytes = Buffer.byteLength(s, "utf8");
  let best = marker(totalBytes, ref);
  let lo = 0;
  let hi = chars.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const headCount = Math.ceil(mid / 2);
    const tailCount = mid - headCount;
    const head = chars.slice(0, headCount).join("");
    const tail = tailCount > 0 ? chars.slice(chars.length - tailCount).join("") : "";
    const dropped = totalBytes - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8");
    const candidate = head + marker(dropped, ref) + tail;
    if (byteLength(candidate) <= budget) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function shrinkFieldToFit(out: Record<string, unknown>, key: string, ref: string | null): boolean {
  const s = out[key] as string;
  const chars = Array.from(s);
  const totalBytes = Buffer.byteLength(s, "utf8");
  let lo = 0;
  let hi = chars.length;
  let applied = false;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const headCount = Math.ceil(mid / 2);
    const tailCount = mid - headCount;
    const head = chars.slice(0, headCount).join("");
    const tail = tailCount > 0 ? chars.slice(chars.length - tailCount).join("") : "";
    const dropped = totalBytes - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8");
    const next = { ...out, [key]: head + marker(dropped, ref) + tail };
    if (byteLength(next) <= EVENT_OUTPUT_CAP) {
      out[key] = next[key];
      applied = true;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return applied;
}

// The blob must be written in the same transaction as the event; callers invoke capEventOutput inside it.
export function capEventOutput(db: SqlDb, value: unknown): unknown {
  const raw = value ?? null;
  if (byteLength(raw) <= EVENT_OUTPUT_CAP) return value;
  try {
    const scrubbed = scrubSecrets(raw, new WeakSet<object>());
    const text = jsonText(scrubbed) ?? "null";
    let ref: string | null = null;
    try {
      ref = storeDbBlob(db, text);
    } catch {
      ref = null;
    }
    if (typeof scrubbed === "string") return shrinkString(scrubbed, ref, EVENT_OUTPUT_CAP);
    if (isPlainObject(scrubbed)) {
      const out: Record<string, unknown> = { ...scrubbed };
      if (byteLength(out) <= EVENT_OUTPUT_CAP) return out;
      const fields = Object.entries(out)
        .filter((e): e is [string, string] => typeof e[1] === "string")
        .sort((a, b) => Buffer.byteLength(b[1], "utf8") - Buffer.byteLength(a[1], "utf8"));
      for (const [key] of fields) {
        if (shrinkFieldToFit(out, key, ref)) return out;
      }
      if (byteLength(out) <= EVENT_OUTPUT_CAP) return out;
    }
    return shrinkString(jsonText(scrubbed) ?? text, ref, EVENT_OUTPUT_CAP);
  } catch {
    return "\n[… output dropped; full output not stored]\n";
  }
}
