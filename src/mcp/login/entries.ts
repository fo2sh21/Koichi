import { randomBytes } from "node:crypto";
import { sha256Hex } from "../../core/state-dir.ts";
import type { KeychainStore } from "../link.ts";

/** Windows Credential Manager holds at most 2,560 bytes per entry; stay well under it. */
export const PIECE_MAX_BYTES = 2_000;
export const MAX_ENTRY_BYTES = 64 * 1024;
const MAX_PIECES = 64;
const MAX_TRACKED_OLD = 4;
const MAX_READ_ATTEMPTS = 3;
const GEN_PATTERN = /^[0-9a-f]{16}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

interface GenerationRef {
  g: string;
  n: number;
}

interface EntryIndex extends GenerationRef {
  v: 1;
  l: number;
  h: string;
  old?: GenerationRef[];
}

function pieceKey(base: string, gen: string, index: number): string {
  return `${base}:p:${gen}:${index}`;
}

function nextKey(base: string): string {
  return `${base}:next`;
}

function isValidGenRef(raw: unknown): raw is GenerationRef {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r["g"] === "string" &&
    GEN_PATTERN.test(r["g"]) &&
    typeof r["n"] === "number" &&
    Number.isInteger(r["n"]) &&
    r["n"] >= 1 &&
    r["n"] <= MAX_PIECES
  );
}

function parseIndex(raw: string | null): EntryIndex | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj["v"] !== 1) return null;
  if (!isValidGenRef(obj)) return null;
  if (
    typeof obj["l"] !== "number" ||
    !Number.isInteger(obj["l"]) ||
    obj["l"] < 1 ||
    obj["l"] > MAX_ENTRY_BYTES
  ) {
    return null;
  }
  if (typeof obj["h"] !== "string" || !SHA256_PATTERN.test(obj["h"])) return null;
  const out: EntryIndex = {
    v: 1,
    g: obj["g"],
    n: obj["n"],
    l: obj["l"],
    h: obj["h"],
  };
  if (Array.isArray(obj["old"])) {
    out.old = obj["old"].filter(isValidGenRef).slice(-MAX_TRACKED_OLD);
  }
  return out;
}

function parseGenRef(raw: string | null): GenerationRef | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isValidGenRef(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Splits text on Unicode code point boundaries so every piece is valid UTF-8 and <= maxBytes. */
function splitUtf8(text: string, maxBytes: number): string[] {
  const pieces: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (currentBytes + chBytes > maxBytes && current.length > 0) {
      pieces.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) pieces.push(current);
  return pieces;
}

async function deleteGeneration(store: KeychainStore, base: string, ref: GenerationRef): Promise<boolean> {
  let ok = true;
  for (let i = 0; i < ref.n; i++) {
    try {
      await store.delete(pieceKey(base, ref.g, i));
    } catch {
      ok = false;
    }
  }
  return ok;
}

async function deleteGenerationChecked(
  store: KeychainStore,
  base: string,
  ref: GenerationRef,
): Promise<Error | undefined> {
  let firstErr: Error | undefined;
  for (let i = 0; i < ref.n; i++) {
    try {
      await store.delete(pieceKey(base, ref.g, i));
    } catch (err) {
      if (!firstErr) firstErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  return firstErr;
}

function dedupeRefs(refs: readonly GenerationRef[]): GenerationRef[] {
  const seen = new Map<string, number>();
  for (const ref of refs) {
    const prev = seen.get(ref.g);
    seen.set(ref.g, prev === undefined ? ref.n : Math.max(prev, ref.n));
  }
  return [...seen.entries()].map(([g, n]) => ({ g, n }));
}

export async function writeEntry(store: KeychainStore, base: string, value: unknown): Promise<void> {
  const json = JSON.stringify(value);
  if (typeof json !== "string") throw new Error("login data could not be saved");
  const totalBytes = Buffer.byteLength(json, "utf8");
  if (totalBytes > MAX_ENTRY_BYTES) throw new Error("login data is too large to keep");
  const pieces = splitUtf8(json, PIECE_MAX_BYTES);
  if (pieces.length < 1 || pieces.length > MAX_PIECES) {
    throw new Error("login data is too large to keep");
  }

  const prevIndex = parseIndex(await store.get(base));
  const prevNext = parseGenRef(await store.get(nextKey(base)));
  if (prevNext && prevNext.g !== prevIndex?.g) {
    if (!(await deleteGeneration(store, base, prevNext))) {
      throw new Error("login data could not be cleaned up");
    }
  }
  const stale: GenerationRef[] = [];
  if (prevIndex) {
    if (prevIndex.old) stale.push(...prevIndex.old);
    stale.push({ g: prevIndex.g, n: prevIndex.n });
  }
  const dedupedStale = dedupeRefs(stale);
  const keepCount = Math.min(dedupedStale.length, MAX_TRACKED_OLD);
  const excessStale = dedupedStale.slice(0, dedupedStale.length - keepCount);
  const oldRefs = dedupedStale.slice(dedupedStale.length - keepCount);
  for (const excess of excessStale) {
    if (excess.g !== prevIndex?.g && !(await deleteGeneration(store, base, excess))) {
      throw new Error("login data could not be cleaned up");
    }
  }

  const gen = randomBytes(8).toString("hex");
  await store.set(nextKey(base), JSON.stringify({ g: gen, n: pieces.length }));

  let written = 0;
  try {
    for (let i = 0; i < pieces.length; i++) {
      await store.set(pieceKey(base, gen, i), pieces[i]!);
      written = i + 1;
    }
    const index: EntryIndex = {
      v: 1,
      g: gen,
      n: pieces.length,
      l: totalBytes,
      h: sha256Hex(json),
      ...(oldRefs.length > 0 ? { old: oldRefs } : {}),
    };
    const indexJson = JSON.stringify(index);
    if (Buffer.byteLength(indexJson, "utf8") > PIECE_MAX_BYTES) {
      throw new Error("login data index is too large to keep");
    }
    await store.set(base, indexJson);
  } catch (err) {
    const nowIndex = parseIndex(await store.get(base).catch(() => null));
    if (nowIndex?.g !== gen) {
      const cleanupCount = Math.min(pieces.length, written + 1);
      if (await deleteGeneration(store, base, { g: gen, n: cleanupCount })) {
        try {
          await store.delete(nextKey(base));
        } catch {}
      }
    }
    throw err;
  }

  try {
    await store.delete(nextKey(base));
  } catch {}
  for (const old of oldRefs) {
    await deleteGeneration(store, base, old);
  }
}

export async function readEntry<T>(store: KeychainStore, base: string): Promise<T | undefined> {
  let rawIndex = await store.get(base);
  for (let attempt = 0; attempt < MAX_READ_ATTEMPTS; attempt++) {
    const index = parseIndex(rawIndex);
    if (!index) return undefined;
    const parts: string[] = [];
    let byteSum = 0;
    let failed = false;
    for (let i = 0; i < index.n; i++) {
      const piece = await store.get(pieceKey(base, index.g, i));
      if (typeof piece !== "string") {
        failed = true;
        break;
      }
      const size = Buffer.byteLength(piece, "utf8");
      if (size > PIECE_MAX_BYTES) {
        failed = true;
        break;
      }
      byteSum += size;
      if (byteSum > MAX_ENTRY_BYTES) {
        failed = true;
        break;
      }
      parts.push(piece);
    }
    if (!failed && byteSum === index.l) {
      const joined = parts.join("");
      if (sha256Hex(joined) === index.h) {
        try {
          return JSON.parse(joined) as T;
        } catch {
          failed = true;
        }
      }
    }
    const nextRawIndex = await store.get(base);
    if (nextRawIndex === rawIndex) return undefined;
    rawIndex = nextRawIndex;
  }
  return undefined;
}

export async function deleteEntry(store: KeychainStore, base: string): Promise<void> {
  const index = parseIndex(await store.get(base));
  const pending = parseGenRef(await store.get(nextKey(base)));
  const indexRefs: GenerationRef[] = [];
  if (index) {
    indexRefs.push({ g: index.g, n: index.n });
    if (index.old) indexRefs.push(...index.old);
  }
  const indexRefSet = dedupeRefs(indexRefs);
  const indexGenSet = new Set(indexRefSet.map((r) => r.g));

  let firstErr: Error | undefined;
  let indexFailed = false;
  for (const ref of indexRefSet) {
    const err = await deleteGenerationChecked(store, base, ref);
    if (err) {
      indexFailed = true;
      if (!firstErr) firstErr = err;
    }
  }

  let pendingFailed = false;
  if (pending && !indexGenSet.has(pending.g)) {
    const err = await deleteGenerationChecked(store, base, pending);
    if (err) {
      pendingFailed = true;
      if (!firstErr) firstErr = err;
    }
  } else if (pending && indexFailed) {
    pendingFailed = true;
  }

  if (!pendingFailed) {
    try {
      await store.delete(nextKey(base));
    } catch (err) {
      if (!firstErr) firstErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  if (!indexFailed) {
    try {
      await store.delete(base);
    } catch (err) {
      if (!firstErr) firstErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  if (firstErr) throw firstErr;
}
