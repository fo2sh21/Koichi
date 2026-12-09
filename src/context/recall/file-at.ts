import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { sha256Hex } from "../../core/state-dir.ts";
import { defaultReadTreeEntries } from "../../core/store/diff.ts";
import { loadCheckpointManifest } from "../../core/store/manifest-v2.ts";
import { readObject } from "../../core/store/packs.ts";
import { isSecretPath } from "../../tools/path-policy.ts";
import { containedIn, rootRealOf } from "../../tools/paths.ts";
import type { ChainHistory } from "../fold/chain.ts";
import { cleanText } from "./fts.ts";

export type FileAt =
  | { ok: false; error: string }
  | {
      ok: true;
      checkpoint: { seq: number; label: string };
      path: string;
      existed: boolean;
      content: string;
      changedSince: "unchanged" | "changed" | "deleted" | "created" | "absent";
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
    const entry = read(hash).find((e) => e.name === parts[i]);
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

// stateDir must be the run's own: the store helpers fall back to the real home state dir when it is undefined.
export function fileAtCheckpoint(h: ChainHistory, o: { stateDir: string | undefined; projectRoot: string; path: string; at: number }): FileAt {
  if (o.stateDir === undefined) return { ok: false, error: "checkpoint store is not available in this run" };
  const rootReal = rootRealOf(o.projectRoot);
  if (rootReal === null) return { ok: false, error: "project root is not available" };
  const abs = resolve(rootReal, o.path);
  const rel = relative(rootReal, abs).replaceAll("\\", "/");
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel) || !containedIn(rootReal, abs)) return { ok: false, error: "path must be inside the project" };
  if (isSecretPath(abs, o.stateDir)) return { ok: false, error: "secret paths are not recalled" };
  const ck = checkpoints(h).filter((c) => c.seq <= o.at).pop();
  if (!ck) return { ok: false, error: `no checkpoint at or before #${o.at}` };
  const base = { checkpoint: { seq: ck.seq, label: ck.label }, path: rel };
  let entry: { kind: string; hash: string | null } | null;
  try {
    const manifestRoot = loadCheckpointManifest(o.stateDir, ck.manifestRef).projectRootReal;
    if (resolve(manifestRoot) !== resolve(rootReal)) return { ok: false, error: "that checkpoint belongs to another project root" };
    entry = treeHash(o.stateDir, ck.treeRef, rel);
  } catch (e) {
    return { ok: false, error: `checkpoint unreadable: ${e instanceof Error ? e.message : String(e)}` };
  }
  const now = currentHash(abs);
  if (entry === null) return { ok: true, ...base, existed: false, content: "", changedSince: now === null ? "absent" : "created" };
  if (entry.kind !== "f" || entry.hash === null) return { ok: false, error: `${rel} was not stored in that checkpoint (${entry.kind === "s" ? "secret" : "not a regular file"})` };
  const data = readObject(o.stateDir, entry.hash).data;
  if (data.includes(0)) return { ok: false, error: `${rel} is binary` };
  return {
    ok: true,
    ...base,
    existed: true,
    content: cleanText(data.toString("utf8")),
    changedSince: now === null ? "deleted" : now === entry.hash ? "unchanged" : "changed",
  };
}
