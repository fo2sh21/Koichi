import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { sha256Hex } from "../../core/state-dir.ts";
import { defaultReadTreeEntries } from "../../core/store/diff.ts";
import { loadCheckpointManifest } from "../../core/store/manifest-v2.ts";
import { readObject } from "../../core/store/packs.ts";
import { isSecretPath } from "../../tools/path-policy.ts";
import { containedIn, rootRealOf, sanitizePathInput, verifyCanonicalExistingChain } from "../../tools/paths.ts";
import type { ChainHistory } from "../fold/chain.ts";
import { scrubStringLarge, stripTerminalEscapes } from "../../core/scrub.ts";
import { fileFromEvents, type FileFromEvents } from "./file-from-events.ts";
import { cleanText } from "./fts.ts";

function cleanFileText(text: string): string {
  if (text.length <= 1_048_576 && Buffer.byteLength(text, "utf8") <= 1_048_576) return cleanText(text);
  const first = scrubStringLarge(text);
  const stripped = stripTerminalEscapes(first);
  return stripped === first ? first : scrubStringLarge(stripped);
}

export type FileAt =
  | { ok: false; error: string }
  | {
      ok: true;
      checkpoint?: { seq: number; label: string };
      path: string;
      existed: boolean;
      content: string;
      changedSince: "unchanged" | "changed" | "deleted" | "created" | "absent";
      source: "checkpoint" | "events";
      exact: boolean;
      note?: string;
    };

interface Ckpt {
  seq: number;
  label: string;
  treeRef: string;
  manifestRef: string;
}

function checkpoints(h: ChainHistory): Ckpt[] {
  const out: Ckpt[] = [];
  for (const e of h.events) {
    if (e.kind !== "checkpoint.created") continue;
    try {
      const p = JSON.parse(e.payload) as Record<string, unknown>;
      if (typeof p["treeRef"] === "string" && typeof p["manifestRef"] === "string") {
        out.push({ seq: e.seq, label: typeof p["label"] === "string" ? p["label"] : "?", treeRef: p["treeRef"], manifestRef: p["manifestRef"] });
      }
    } catch {}
  }
  return out;
}

function treeHash(stateDir: string, treeRef: string, rel: string): { kind: string; hash: string | null } | null {
  const read = defaultReadTreeEntries(stateDir);
  const parts = rel.split("/");
  let hash = treeRef;
  for (let i = 0; i < parts.length; i++) {
    const entries = read(hash);
    let entry = entries.find((e) => e.name === parts[i]);
    if (!entry && process.platform === "win32") {
      const lower = parts[i]!.toLowerCase();
      const matches = entries.filter((e) => e.name.toLowerCase() === lower);
      if (matches.length === 1) entry = matches[0];
    }
    if (!entry) return null;
    if (i === parts.length - 1) return { kind: entry.kind, hash: entry.hash };
    if (entry.kind !== "t" || entry.hash === null) return null;
    hash = entry.hash;
  }
  return null;
}

function currentHash(abs: string): string | null {
  try {
    return sha256Hex(readFileSync(abs));
  } catch {
    return null;
  }
}

function changedOf(text: string, existed: boolean, now: string | null): "unchanged" | "changed" | "deleted" | "created" | "absent" {
  if (now === null) return existed ? "deleted" : "absent";
  if (!existed) return "created";
  return sha256Hex(text) === now ? "unchanged" : "changed";
}

function answerFromEvents(
  ev: FileFromEvents,
  o: { rel: string; now: string | null; ck: { seq: number; label: string } | undefined; base: { seq: number; content: string | null } | undefined; missing: string; at: number },
): FileAt {
  const fallback = o.base?.content;
  const content = ev.exact ? ev.content : (ev.content !== undefined ? ev.content : fallback);
  if (content === undefined) return { ok: false, error: o.missing };
  const from = ev.from ?? o.base?.seq;
  const source: "checkpoint" | "events" = o.base !== undefined && (from === undefined || from <= o.base.seq) ? "checkpoint" : "events";
  const existed = content !== null;
  const text = content ?? "";
  const baseOut = { path: o.rel, existed, content: cleanFileText(text), changedSince: changedOf(text, existed, o.now), source, exact: ev.exact };
  if (ev.exact) {
    return o.ck === undefined ? { ok: true, ...baseOut } : { ok: true, checkpoint: o.ck, ...baseOut };
  }
  const shownAs = source === "checkpoint" && o.ck !== undefined ? `checkpoint #${o.ck.seq}` : `event #${from ?? o.at}`;
  const note = `${ev.reason}; shown as of ${shownAs}`;
  return o.ck === undefined ? { ok: true, ...baseOut, note } : { ok: true, checkpoint: o.ck, ...baseOut, note };
}

// stateDir must be the run's own: the store helpers fall back to the real home state dir when it is undefined.
export function fileAtCheckpoint(h: ChainHistory, o: { stateDir: string | undefined; projectRoot: string; path: string; at: number }): FileAt {
  const rootReal = rootRealOf(o.projectRoot);
  if (rootReal === null) return { ok: false, error: "project root is not available" };
  if (!sanitizePathInput(o.path).ok) return { ok: false, error: "path must be inside the project" };
  const rawAbs = resolve(rootReal, o.path);
  const rawRel = relative(rootReal, rawAbs).replaceAll("\\", "/");
  if (rawRel.length === 0 || rawRel.startsWith("..") || isAbsolute(rawRel) || !containedIn(rootReal, rawAbs)) return { ok: false, error: "path must be inside the project" };
  const checked = verifyCanonicalExistingChain(rootReal, rawAbs);
  if (!checked.ok) return { ok: false, error: "path must be inside the project" };
  const abs = checked.canonicalTarget;
  const rel = relative(rootReal, abs).replaceAll("\\", "/");
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) return { ok: false, error: "path must be inside the project" };
  if (isSecretPath(abs, o.stateDir)) return { ok: false, error: "secret paths are not recalled" };
  const missing = o.stateDir === undefined ? "checkpoint store is not available in this run" : `no checkpoint at or before #${o.at}`;
  const ck = o.stateDir === undefined ? undefined : checkpoints(h).filter((c) => c.seq <= o.at).pop();
  if (ck === undefined) {
    return answerFromEvents(
      fileFromEvents(h.events, rootReal, rel, o.at, undefined, { stateDir: o.stateDir }),
      { rel, now: currentHash(abs), ck: undefined, base: undefined, missing, at: o.at },
    );
  }
  const base = { checkpoint: { seq: ck.seq, label: ck.label }, path: rel };
  let entry: { kind: string; hash: string | null } | null;
  try {
    const manifestRoot = loadCheckpointManifest(o.stateDir as string, ck.manifestRef).projectRootReal;
    if (resolve(manifestRoot) !== resolve(rootReal)) return { ok: false, error: "that checkpoint belongs to another project root" };
    entry = treeHash(o.stateDir as string, ck.treeRef, rel);
  } catch (e) {
    return { ok: false, error: `checkpoint unreadable: ${e instanceof Error ? e.message : String(e)}` };
  }
  const now = currentHash(abs);
  if (entry === null) {
    const ev = fileFromEvents(h.events, rootReal, rel, o.at, { seq: ck.seq, content: null }, { stateDir: o.stateDir });
    if (ev.exact && ev.from === ck.seq) {
      return { ok: true, ...base, existed: false, content: "", changedSince: now === null ? "absent" : "created", source: "checkpoint", exact: true };
    }
    return answerFromEvents(ev, { rel, now, ck: base.checkpoint, base: { seq: ck.seq, content: null }, missing, at: o.at });
  }
  if (entry.kind !== "f" || entry.hash === null) return { ok: false, error: `${rel} was not stored in that checkpoint (${entry.kind === "s" ? "secret" : "not a regular file"})` };
  const data = readObject(o.stateDir as string, entry.hash).data;
  if (data.includes(0)) return { ok: false, error: `${rel} is binary` };
  const text = data.toString("utf8");
  const ev = fileFromEvents(h.events, rootReal, rel, o.at, { seq: ck.seq, content: text }, { stateDir: o.stateDir });
  if (ev.exact && ev.from === ck.seq) {
    return {
      ok: true,
      ...base,
      existed: true,
      content: cleanFileText(text),
      changedSince: now === null ? "deleted" : now === entry.hash ? "unchanged" : "changed",
      source: "checkpoint",
      exact: true,
    };
  }
  return answerFromEvents(ev, { rel, now, ck: base.checkpoint, base: { seq: ck.seq, content: text }, missing, at: o.at });
}
