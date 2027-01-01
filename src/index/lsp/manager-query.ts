import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { sha256Hex } from "../../core/state-dir.ts";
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
  readonly siblingSettleMs: number;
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

export const HUNG_STOP_WINDOWS = 5;
export const PROGRESS_STOP_WINDOWS = 30;

function stopIfHung(cfg: QueryConfig, entry: ServerEntry, client: LspClient): boolean {
  if (entry.consecutiveTimeouts < cfg.timeoutLimit) return false;
  const now = cfg.now();
  const first = entry.firstTimeoutAt ?? now;
  const silentSince = Math.max(first, entry.lastOutputAt);
  const lastProgress = entry.lastProgressAt ?? null;
  const progressRecent = lastProgress !== null && now - lastProgress < cfg.hangMs;
  const limit = progressRecent ? PROGRESS_STOP_WINDOWS : HUNG_STOP_WINDOWS;
  if (now - silentSince >= cfg.hangMs || now - first >= limit * cfg.hangMs) {
    void client.forceStop("stopped answering").catch(() => undefined);
    return true;
  }
  return false;
}

function checkSkippedOrHung(cfg: QueryConfig, entry: ServerEntry, client: LspClient, editedAbs: string): boolean {
  if (entry.consecutiveTimeouts < cfg.timeoutLimit) return false;
  if (stopIfHung(cfg, entry, client)) return true;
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
  const outcome = sendDocState(client, doc);
  if (outcome === "not sent") {
    closeDoc(entry, client, rel);
    return null;
  }
  return { doc, changed: outcome === "changed" };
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
      stopIfHung(cfg, entry, client);
      return null;
    }
    byFile.set(loc.rel, { content: "", diagnostics: [] });
    docVersions.set(loc.rel, 0);
  } else {
    const doc = trackDoc(entry, loc.rel, loc.absReal, read.text, cfg.now());
    const outcome = sendDocState(client, doc);
    if (outcome === "not sent") {
      closeDoc(entry, client, doc.rel);
      return null;
    }
    if (checkSkippedOrHung(cfg, entry, client, doc.abs)) return null;
    const editedRes = await client.diagnosticsFor(doc.abs, {
      timeoutMs: Math.max(0, deadline - cfg.now()),
      signal: input.signal,
      expectedVersion: client.versionOf(doc.abs),
      allowCachedPush: outcome !== "changed",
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
    entryId: entry.id,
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
  if (input.preContent !== undefined && input.preContent !== token.editedContent) return null;
  if (input.preSha256 !== undefined) {
    const expected =
      token.editedContent === "" && token.docVersions.get(token.editedRel) === 0
        ? null
        : sha256Hex(Buffer.from(token.editedContent, "utf8"));
    if (input.preSha256 !== expected) return null;
  }
  syncOpenDocs(entry, client, loc.rel);
  const read = readIndexable(entry.root, loc.rel, { stateDir: entry.spec.stateDir });
  if (!read.ok) {
    closeDoc(entry, client, loc.rel);
    return null;
  }
  const doc = trackDoc(entry, loc.rel, loc.absReal, read.text, cfg.now());
  const isPush = client.mode === "push";
  const changeSeq = isPush ? client.currentSeq() : 0;
  const siblingBaselines = new Map<string, { abs: string; content: string; expectedCount: number | undefined; diagnostics: readonly Diagnostic[] }>();
  if (isPush) {
    for (const rel of token.scope) {
      if (rel === doc.rel) continue;
      const sibDoc = entry.docs.get(rel);
      const base = token.byFile.get(rel);
      const expectedCount = token.docVersions.get(rel);
      if (!sibDoc || !base || sibDoc.changeCount !== expectedCount || sibDoc.text !== base.content) continue;
      siblingBaselines.set(rel, {
        abs: sibDoc.abs,
        content: base.content,
        expectedCount,
        diagnostics: client.latestPush(sibDoc.abs) ?? base.diagnostics,
      });
    }
  }
  const outcome = sendDocState(client, doc);
  if (outcome === "not sent") {
    closeDoc(entry, client, doc.rel);
    return null;
  }
  const changed = outcome === "changed";
  if (checkSkippedOrHung(cfg, entry, client, doc.abs)) return null;
  const deadline = cfg.now() + cfg.afterTimeoutMs;
  const editedRes = await client.diagnosticsFor(doc.abs, {
    timeoutMs: Math.max(0, deadline - cfg.now()),
    signal: input.signal,
    expectedVersion: client.versionOf(doc.abs),
    allowCachedPush: !changed && doc.text === token.editedContent,
  });
  if (editedRes.status === "timeout") {
    recordTimeout(entry, cfg.now());
    return null;
  }
  if (editedRes.status !== "ok") return null;
  resetTimeouts(entry);
  const baseEdited = token.byFile.get(doc.rel);
  if (!baseEdited) return null;
  const beforeAll: Diagnostic[] = [...baseEdited.diagnostics];
  const afterAll: Diagnostic[] = [...editedRes.diagnostics];

  if (isPush) {
    const settleDeadline = Math.min(deadline, cfg.now() + cfg.siblingSettleMs);
    const remaining = Math.max(0, settleDeadline - cfg.now());
    if (changed && siblingBaselines.size > 0 && !input.signal?.aborted && remaining > 0) {
      const settled = await Promise.all(
        [...siblingBaselines.entries()].map(async ([rel, sib]) => {
          const res = await client.diagnosticsFor(sib.abs, {
            timeoutMs: remaining,
            signal: input.signal,
            afterSeq: changeSeq,
            requireAfterSeq: true,
          });
          return { rel, sib, res };
        }),
      );
      for (const { rel, sib, res } of settled) {
        if (res.status !== "ok") continue;
        const afterDoc = entry.docs.get(rel);
        if (!afterDoc || afterDoc.changeCount !== sib.expectedCount || afterDoc.text !== sib.content) continue;
        beforeAll.push(...sib.diagnostics);
        afterAll.push(...res.diagnostics);
      }
    }
    return newDiagnostics(beforeAll, afterAll, doc.rel, { before: baseEdited.content, after: doc.text });
  }

  for (const rel of token.scope) {
    if (rel === doc.rel) continue;
    if (input.signal?.aborted || cfg.now() >= deadline) break;
    const sibDoc = entry.docs.get(rel);
    const base = token.byFile.get(rel);
    const expectedCount = token.docVersions.get(rel);
    if (!sibDoc || !base || sibDoc.changeCount !== expectedCount || sibDoc.text !== base.content) continue;
    const res = await client.diagnosticsFor(sibDoc.abs, {
      timeoutMs: Math.max(0, deadline - cfg.now()),
      signal: input.signal,
      expectedVersion: client.versionOf(sibDoc.abs),
      allowCachedPush: true,
    });
    if (res.status !== "ok") continue;
    const afterDoc = entry.docs.get(rel);
    if (!afterDoc || afterDoc.changeCount !== expectedCount || afterDoc.text !== base.content) continue;
    beforeAll.push(...base.diagnostics);
    afterAll.push(...res.diagnostics);
  }
  return newDiagnostics(beforeAll, afterAll, doc.rel, { before: baseEdited.content, after: doc.text });
}
