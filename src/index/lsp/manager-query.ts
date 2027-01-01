import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { readIndexable } from "../listing.ts";
import type { LspClient } from "./client.ts";
import { newDiagnostics, type Diagnostic, type NewDiagnosticsResult } from "./diff.ts";
import {
  closeDoc,
  otherOpenDocs,
  sendDocState,
  syncOpenDocs,
  trackDoc,
  type AfterInput,
  type BaselineToken,
  type BeforeInput,
  type ServerEntry,
  type TrackedDoc,
} from "./manager-docs.ts";

export interface QueryConfig {
  readonly now: () => number;
  readonly maxOpenDocs: number;
  readonly beforeTimeoutMs: number;
  readonly afterTimeoutMs: number;
  readonly timeoutLimit: number;
  readonly hangMs: number;
  readonly nextTokenId: () => number;
}

function recordTimeout(entry: ServerEntry, nowMs: number): void {
  if (entry.firstTimeoutAt === null) entry.firstTimeoutAt = nowMs;
  entry.consecutiveTimeouts++;
}

function resetTimeouts(entry: ServerEntry): void {
  entry.consecutiveTimeouts = 0;
  entry.firstTimeoutAt = null;
}

function checkSkippedOrHung(cfg: QueryConfig, entry: ServerEntry, client: LspClient, editedAbs: string): boolean {
  if (entry.consecutiveTimeouts < cfg.timeoutLimit) return false;
  const silentSince = Math.max(entry.firstTimeoutAt ?? cfg.now(), entry.lastOutputAt);
  if (cfg.now() - silentSince >= cfg.hangMs) {
    void client.forceStop("stopped answering").catch(() => undefined);
    return true;
  }
  client.probeDiagnostic(editedAbs);
  return true;
}

export function prepareEdited(
  entry: ServerEntry,
  client: LspClient,
  rel: string,
  absReal: string,
  nowMs: number,
): { doc: TrackedDoc; changed: boolean } | null {
  syncOpenDocs(entry, client);
  const read = readIndexable(entry.root, rel, { stateDir: entry.spec.stateDir });
  if (!read.ok) {
    closeDoc(entry, client, rel);
    return null;
  }
  const doc = trackDoc(entry, rel, absReal, read.text, nowMs);
  return { doc, changed: sendDocState(client, doc) };
}

function isMissingEnoent(abs: string): boolean {
  try {
    lstatSync(abs);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export async function runBefore(
  cfg: QueryConfig,
  entry: ServerEntry,
  client: LspClient,
  loc: { rel: string; absReal: string },
  input: BeforeInput,
): Promise<BaselineToken | null> {
  syncOpenDocs(entry, client);
  const read = readIndexable(entry.root, loc.rel, { stateDir: entry.spec.stateDir });
  const byFile = new Map<string, { content: string; diagnostics: Diagnostic[] }>();
  const docVersions = new Map<string, number>();
  const scope = [loc.rel];
  const deadline = cfg.now() + cfg.beforeTimeoutMs;
  let editedContent = "";

  if (!read.ok) {
    if (read.reason !== "missing") return null;
    if (!isMissingEnoent(loc.absReal) || !isMissingEnoent(resolve(input.abs))) return null;
    if (entry.consecutiveTimeouts >= cfg.timeoutLimit) {
      const silentSince = Math.max(entry.firstTimeoutAt ?? cfg.now(), entry.lastOutputAt);
      if (cfg.now() - silentSince >= cfg.hangMs) void client.forceStop("stopped answering").catch(() => undefined);
      return null;
    }
    byFile.set(loc.rel, { content: "", diagnostics: [] });
    docVersions.set(loc.rel, 0);
  } else {
    const doc = trackDoc(entry, loc.rel, loc.absReal, read.text, cfg.now());
    const changed = sendDocState(client, doc);
    if (checkSkippedOrHung(cfg, entry, client, doc.abs)) return null;
    const editedRes = await client.diagnosticsFor(doc.abs, {
      timeoutMs: Math.max(0, deadline - cfg.now()),
      signal: input.signal,
      expectedVersion: client.versionOf(doc.abs),
      allowCachedPush: !changed,
    });
    if (editedRes.status === "timeout") {
      recordTimeout(entry, cfg.now());
      return null;
    }
    if (editedRes.status !== "ok") return null;
    resetTimeouts(entry);
    editedContent = doc.text;
    byFile.set(doc.rel, { content: doc.text, diagnostics: [...editedRes.diagnostics] });
    docVersions.set(doc.rel, doc.changeCount);
  }

  for (const sibling of otherOpenDocs(entry, loc.rel, cfg.maxOpenDocs)) {
    if (input.signal?.aborted || cfg.now() >= deadline) break;
    const res = await client.diagnosticsFor(sibling.abs, {
      timeoutMs: Math.max(0, deadline - cfg.now()),
      signal: input.signal,
      expectedVersion: client.versionOf(sibling.abs),
      allowCachedPush: true,
    });
    if (res.status !== "ok") continue;
    byFile.set(sibling.rel, { content: sibling.text, diagnostics: [...res.diagnostics] });
    docVersions.set(sibling.rel, sibling.changeCount);
    scope.push(sibling.rel);
  }
  return {
    id: cfg.nextTokenId(),
    serverKey: entry.key,
    root: entry.root,
    editedRel: loc.rel,
    editedContent,
    scope,
    byFile,
    docVersions,
    createdAt: cfg.now(),
  };
}

export async function runAfter(
  cfg: QueryConfig,
  entry: ServerEntry,
  client: LspClient,
  token: BaselineToken,
  loc: { rel: string; absReal: string },
  input: AfterInput,
): Promise<NewDiagnosticsResult | null> {
  const synced = prepareEdited(entry, client, loc.rel, loc.absReal, cfg.now());
  if (!synced) return null;
  if (checkSkippedOrHung(cfg, entry, client, synced.doc.abs)) return null;
  const deadline = cfg.now() + cfg.afterTimeoutMs;
  const editedRes = await client.diagnosticsFor(synced.doc.abs, {
    timeoutMs: Math.max(0, deadline - cfg.now()),
    signal: input.signal,
    expectedVersion: client.versionOf(synced.doc.abs),
    allowCachedPush: !synced.changed && synced.doc.text === token.editedContent,
  });
  if (editedRes.status === "timeout") {
    recordTimeout(entry, cfg.now());
    return null;
  }
  if (editedRes.status !== "ok") return null;
  resetTimeouts(entry);
  const baseEdited = token.byFile.get(synced.doc.rel);
  if (!baseEdited) return null;
  const beforeAll: Diagnostic[] = [...baseEdited.diagnostics];
  const afterAll: Diagnostic[] = [...editedRes.diagnostics];
  for (const rel of token.scope) {
    if (rel === synced.doc.rel) continue;
    if (input.signal?.aborted || cfg.now() >= deadline) break;
    const doc = entry.docs.get(rel);
    const base = token.byFile.get(rel);
    const expectedCount = token.docVersions.get(rel);
    if (!doc || !base || doc.changeCount !== expectedCount || doc.text !== base.content) continue;
    const res = await client.diagnosticsFor(doc.abs, {
      timeoutMs: Math.max(0, deadline - cfg.now()),
      signal: input.signal,
      expectedVersion: client.versionOf(doc.abs),
      allowCachedPush: true,
    });
    if (res.status !== "ok") continue;
    const afterDoc = entry.docs.get(rel);
    if (!afterDoc || afterDoc.changeCount !== expectedCount || afterDoc.text !== base.content) continue;
    beforeAll.push(...base.diagnostics);
    afterAll.push(...res.diagnostics);
  }
  return newDiagnostics(beforeAll, afterAll, synced.doc.rel);
}
