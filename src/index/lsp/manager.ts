import { norm } from "../../tools/contracts.ts";
import { canonicalFloorChecker } from "../../tools/path-policy.ts";
import { readIndexable } from "../listing.ts";
import { LspClient } from "./client.ts";
import { newDiagnostics, type Diagnostic, type NewDiagnosticsResult } from "./diff.ts";
import {
  CHANGE_TYPE_CODE,
  closeDoc,
  otherOpenDocs,
  relInsideRoot,
  sendDocState,
  serverKeyOf,
  supportsExt,
  syncOpenDocs,
  trackDoc,
  type AfterInput,
  type BaselineToken,
  type BeforeInput,
  type FileChange,
  type FileChangeType,
  type LspFailedEvent,
  type LspLaunchSpec,
  type LspManagerOptions,
  type LspServerState,
  type LspServerStatus,
  type ServerEntry,
  type TimerHandle,
  type TouchInput,
  type TrackedDoc,
} from "./manager-docs.ts";
import { canonicalRoot } from "./protocol.ts";

export type {
  AfterInput,
  BaselineToken,
  BeforeInput,
  FileChange,
  FileChangeType,
  LspFailedEvent,
  LspLaunchSpec,
  LspManagerOptions,
  LspServerState,
  LspServerStatus,
  TimerHandle,
  TouchInput,
};

const DEFAULT_MAX_SERVERS = 2;
const DEFAULT_MAX_OPEN_DOCS = 8;
const DEFAULT_BEFORE_TIMEOUT_MS = 500;
const DEFAULT_AFTER_TIMEOUT_MS = 1500;
const DEFAULT_START_LIMIT_MS = 15_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 500;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_MAX_RESTARTS = 3;
const DEFAULT_TIMEOUT_LIMIT = 3;

function defaultSetTimer(fn: () => void, ms: number): TimerHandle {
  const timer = setTimeout(fn, Math.max(0, Math.floor(ms)));
  timer.unref?.();
  return timer;
}

function defaultClearTimer(handle: TimerHandle): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

function defaultBackoff(attempt: number): number {
  return 1000 * 2 ** Math.max(0, attempt - 1);
}

export class LspManager {
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => TimerHandle;
  private readonly clearTimer: (handle: TimerHandle) => void;
  private readonly maxServers: number;
  private readonly maxOpenDocs: number;
  private readonly beforeTimeoutMs: number;
  private readonly afterTimeoutMs: number;
  private readonly startLimitMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly maxRestarts: number;
  private readonly backoffMs: (attempt: number) => number;
  private readonly timeoutLimit: number;
  private readonly onEvent?: (event: LspFailedEvent) => void;
  private readonly entries = new Map<string, ServerEntry>();
  private readonly stopping = new Set<Promise<void>>();
  private nextTokenId = 0;
  private closed = false;

  constructor(opts: LspManagerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? defaultSetTimer;
    this.clearTimer = opts.clearTimer ?? defaultClearTimer;
    this.maxServers = opts.maxServers ?? DEFAULT_MAX_SERVERS;
    this.maxOpenDocs = opts.maxOpenDocs ?? DEFAULT_MAX_OPEN_DOCS;
    this.beforeTimeoutMs = opts.beforeTimeoutMs ?? DEFAULT_BEFORE_TIMEOUT_MS;
    this.afterTimeoutMs = opts.afterTimeoutMs ?? DEFAULT_AFTER_TIMEOUT_MS;
    this.startLimitMs = opts.startLimitMs ?? DEFAULT_START_LIMIT_MS;
    this.shutdownTimeoutMs = opts.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.maxRestarts = opts.maxRestarts ?? DEFAULT_MAX_RESTARTS;
    this.backoffMs = opts.backoffMs ?? defaultBackoff;
    this.timeoutLimit = opts.consecutiveTimeoutLimit ?? DEFAULT_TIMEOUT_LIMIT;
    this.onEvent = opts.onEvent;
  }

  touch(input: TouchInput): void {
    try {
      if (this.closed) return;
      const rootReal = canonicalRoot(input.root);
      const key = serverKeyOf(input.server.row.name, rootReal);
      const floor = canonicalFloorChecker(input.server.stateDir, rootReal);
      const loc = relInsideRoot(rootReal, input.abs, floor);
      if (!loc) return;
      const read = readIndexable(rootReal, loc.rel, { stateDir: input.server.stateDir });
      if (!read.ok) return;
      let entry = this.entries.get(key);
      if (entry?.state === "failed") return;
      if (!entry) {
        if (!this.ensureRoom()) return;
        entry = {
          key,
          spec: input.server,
          root: rootReal,
          floor,
          state: "stopped",
          client: null,
          docs: new Map(),
          restarts: 0,
          consecutiveTimeouts: 0,
          inFlight: 0,
          lastUsedAt: this.now(),
          intentionalStop: false,
          idleTimer: null,
          backoffTimer: null,
        };
        this.entries.set(key, entry);
        trackDoc(entry, loc.rel, loc.absReal, read.text, this.now());
        this.launch(entry);
        return;
      }
      entry.lastUsedAt = this.now();
      this.resetIdleTimer(entry);
      const doc = trackDoc(entry, loc.rel, loc.absReal, read.text, this.now());
      if (entry.state === "ready" && entry.client?.isReady) sendDocState(entry.client, doc);
    } catch {}
  }

  async before(input: BeforeInput): Promise<BaselineToken | null> {
    try {
      if (this.closed || input.signal?.aborted) return null;
      const rootReal = canonicalRoot(input.root);
      const entry = this.pickEntryForFile(rootReal, input.abs);
      if (!entry || entry.state !== "ready" || !entry.client?.isReady) return null;
      const loc = relInsideRoot(rootReal, input.abs, entry.floor);
      if (!loc) return null;
      return await this.withInFlight(entry, async (client) => {
        const synced = this.prepareEdited(entry, client, loc.rel, loc.absReal);
        if (!synced) return null;
        if (entry.consecutiveTimeouts >= this.timeoutLimit) {
          client.probeDiagnostic(synced.doc.abs);
          return null;
        }
        const deadline = this.now() + this.beforeTimeoutMs;
        const editedRes = await client.diagnosticsFor(synced.doc.abs, {
          timeoutMs: Math.max(0, deadline - this.now()),
          signal: input.signal,
          expectedVersion: client.versionOf(synced.doc.abs),
          allowCachedPush: !synced.changed,
        });
        if (editedRes.status === "timeout") {
          entry.consecutiveTimeouts++;
          return null;
        }
        if (editedRes.status !== "ok") return null;
        entry.consecutiveTimeouts = 0;
        const byFile = new Map<string, { content: string; diagnostics: Diagnostic[] }>();
        const docVersions = new Map<string, number>();
        byFile.set(synced.doc.rel, { content: synced.doc.text, diagnostics: [...editedRes.diagnostics] });
        docVersions.set(synced.doc.rel, synced.doc.changeCount);
        const scope = [synced.doc.rel];
        for (const sibling of otherOpenDocs(entry, synced.doc.rel, this.maxOpenDocs)) {
          if (input.signal?.aborted || this.now() >= deadline) break;
          const res = await client.diagnosticsFor(sibling.abs, {
            timeoutMs: Math.max(0, deadline - this.now()),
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
          id: ++this.nextTokenId,
          serverKey: entry.key,
          root: entry.root,
          editedRel: synced.doc.rel,
          editedContent: synced.doc.text,
          scope,
          byFile,
          docVersions,
          createdAt: this.now(),
        };
      });
    } catch {
      return null;
    }
  }

  async after(token: BaselineToken | null | undefined, input: AfterInput): Promise<NewDiagnosticsResult | null> {
    try {
      if (!token || this.closed || input.signal?.aborted) return null;
      const entry = this.entries.get(token.serverKey);
      if (!entry || entry.state !== "ready" || !entry.client?.isReady) return null;
      const loc = relInsideRoot(entry.root, input.abs, entry.floor);
      if (!loc || loc.rel !== token.editedRel) return null;
      return await this.withInFlight(entry, async (client) => {
        const synced = this.prepareEdited(entry, client, loc.rel, loc.absReal);
        if (!synced) return null;
        if (entry.consecutiveTimeouts >= this.timeoutLimit) {
          client.probeDiagnostic(synced.doc.abs);
          return null;
        }
        const deadline = this.now() + this.afterTimeoutMs;
        const editedRes = await client.diagnosticsFor(synced.doc.abs, {
          timeoutMs: Math.max(0, deadline - this.now()),
          signal: input.signal,
          expectedVersion: client.versionOf(synced.doc.abs),
          allowCachedPush: !synced.changed && synced.doc.text === token.editedContent,
        });
        if (editedRes.status === "timeout") {
          entry.consecutiveTimeouts++;
          return null;
        }
        if (editedRes.status !== "ok") return null;
        entry.consecutiveTimeouts = 0;
        const baseEdited = token.byFile.get(synced.doc.rel);
        if (!baseEdited) return null;
        const beforeAll: Diagnostic[] = [...baseEdited.diagnostics];
        const afterAll: Diagnostic[] = [...editedRes.diagnostics];
        for (const rel of token.scope) {
          if (rel === synced.doc.rel) continue;
          if (input.signal?.aborted || this.now() >= deadline) break;
          const doc = entry.docs.get(rel);
          const base = token.byFile.get(rel);
          const expectedCount = token.docVersions.get(rel);
          if (!doc || !base || doc.changeCount !== expectedCount || doc.text !== base.content) continue;
          const res = await client.diagnosticsFor(doc.abs, {
            timeoutMs: Math.max(0, deadline - this.now()),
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
      });
    } catch {
      return null;
    }
  }

  filesChanged(root: string, changes: readonly FileChange[]): void {
    try {
      const rootKey = norm(canonicalRoot(root));
      for (const entry of this.entries.values()) {
        if (norm(entry.root) !== rootKey || entry.state !== "ready" || !entry.client?.isReady) continue;
        const valid: Array<{ abs: string; type: 1 | 2 | 3 }> = [];
        for (const change of changes) {
          const loc = relInsideRoot(entry.root, change.abs, entry.floor);
          if (!loc) continue;
          if (change.type === "deleted") closeDoc(entry, entry.client, loc.rel);
          valid.push({ abs: loc.absReal, type: CHANGE_TYPE_CODE[change.type] });
        }
        if (valid.length > 0) entry.client.didChangeWatchedFiles(valid);
      }
    } catch {}
  }

  async stopServer(name: string, root: string, reason = "stopped"): Promise<void> {
    const entry = this.entries.get(serverKeyOf(name, canonicalRoot(root)));
    if (entry) await this.disposeEntry(entry, reason, true);
  }

  status(): LspServerStatus[] {
    return [...this.entries.values()].map((entry) => ({
      name: entry.spec.row.name,
      root: entry.root,
      state: entry.state,
      restarts: entry.restarts,
      consecutiveTimeouts: entry.consecutiveTimeouts,
      openDocs: entry.docs.size,
      inFlight: entry.inFlight,
      ...(entry.lastError === undefined ? {} : { lastError: entry.lastError }),
      ...(entry.client ? { mode: entry.client.mode } : {}),
      lastUsedAt: entry.lastUsedAt,
    }));
  }

  async close(): Promise<void> {
    this.closed = true;
    const all = [...this.entries.values()];
    this.entries.clear();
    await Promise.all([...all.map((e) => this.disposeEntry(e, "closed", true)), ...this.stopping]);
  }

  private async withInFlight<T>(entry: ServerEntry, fn: (client: LspClient) => Promise<T | null>): Promise<T | null> {
    entry.lastUsedAt = this.now();
    this.resetIdleTimer(entry);
    entry.inFlight++;
    try {
      const client = entry.client;
      return client?.isReady ? await fn(client) : null;
    } finally {
      entry.inFlight--;
      entry.lastUsedAt = this.now();
      this.resetIdleTimer(entry);
    }
  }

  private prepareEdited(entry: ServerEntry, client: LspClient, rel: string, absReal: string): { doc: TrackedDoc; changed: boolean } | null {
    syncOpenDocs(entry, client);
    const read = readIndexable(entry.root, rel, { stateDir: entry.spec.stateDir });
    if (!read.ok) {
      closeDoc(entry, client, rel);
      return null;
    }
    const doc = trackDoc(entry, rel, absReal, read.text, this.now());
    return { doc, changed: sendDocState(client, doc) };
  }

  private pickEntryForFile(rootReal: string, abs: string): ServerEntry | undefined {
    const rootKey = norm(rootReal);
    let best: ServerEntry | undefined;
    for (const entry of this.entries.values()) {
      if (norm(entry.root) !== rootKey || !supportsExt(entry.spec.row, abs)) continue;
      if (!best || (entry.state === "ready" && best.state !== "ready") || entry.lastUsedAt > best.lastUsedAt) best = entry;
    }
    return best;
  }

  private ensureRoom(): boolean {
    const live = [...this.entries.values()].filter((e) => e.client !== null);
    if (live.length < this.maxServers) return true;
    const victim = live.filter((e) => e.inFlight === 0).sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
    if (!victim) return false;
    void this.disposeEntry(victim, "evicted", true);
    return true;
  }

  private launch(entry: ServerEntry): void {
    entry.state = "starting";
    entry.intentionalStop = false;
    const client = new LspClient({
      file: entry.spec.resolved.file,
      args: entry.spec.resolved.args,
      projectRoot: entry.root,
      stateDir: entry.spec.stateDir,
      env: entry.spec.env,
      startLimitMs: this.startLimitMs,
      shutdownTimeoutMs: this.shutdownTimeoutMs,
      onAnswered: () => { entry.consecutiveTimeouts = 0; },
      onExit: (reason) => this.handleExit(entry, client, reason),
    });
    entry.client = client;
    void client.initialize().then(
      () => {
        if (entry.client !== client || entry.intentionalStop || this.closed) return void client.close();
        entry.state = "ready";
        entry.lastUsedAt = this.now();
        this.resetIdleTimer(entry);
        for (const doc of entry.docs.values()) doc.openedOnClient = false;
        syncOpenDocs(entry, client);
      },
      (err) => {
        if (entry.client === client && !entry.intentionalStop) {
          void client.forceStop(err instanceof Error ? err.message : String(err));
        }
      },
    );
  }

  private handleExit(entry: ServerEntry, client: LspClient, reason: string): void {
    if (entry.client !== client) return;
    entry.client = null;
    this.clearIdleTimer(entry);
    if (entry.intentionalStop || this.closed) {
      entry.state = "stopped";
      return;
    }
    entry.restarts++;
    entry.lastError = reason;
    if (entry.restarts > this.maxRestarts) {
      entry.state = "failed";
      this.onEvent?.({ type: "failed", name: entry.spec.row.name, root: entry.root, reason, restarts: entry.restarts });
      return;
    }
    entry.state = "backoff";
    entry.backoffTimer = this.setTimer(() => {
      entry.backoffTimer = null;
      if (this.closed || entry.intentionalStop || entry.state !== "backoff") return;
      if (!this.ensureRoom()) { entry.state = "stopped"; return; }
      this.launch(entry);
    }, this.backoffMs(entry.restarts));
  }

  private resetIdleTimer(entry: ServerEntry): void {
    this.clearIdleTimer(entry);
    entry.idleTimer = this.setTimer(() => {
      entry.idleTimer = null;
      if (entry.state !== "ready" || entry.inFlight > 0) return;
      if (this.now() - entry.lastUsedAt < this.idleTimeoutMs) return this.resetIdleTimer(entry);
      void this.disposeEntry(entry, "idle", true);
    }, this.idleTimeoutMs);
  }

  private clearIdleTimer(entry: ServerEntry): void {
    if (entry.idleTimer === null) return;
    this.clearTimer(entry.idleTimer);
    entry.idleTimer = null;
  }

  private disposeEntry(entry: ServerEntry, reason: string, remove: boolean): Promise<void> {
    entry.intentionalStop = true;
    this.clearIdleTimer(entry);
    if (entry.backoffTimer !== null) {
      this.clearTimer(entry.backoffTimer);
      entry.backoffTimer = null;
    }
    if (remove) this.entries.delete(entry.key);
    const client = entry.client;
    entry.client = null;
    entry.state = "stopped";
    if (!client) return Promise.resolve();
    const stop = reason === "closed" || reason === "idle" || reason === "evicted" ? client.close() : client.forceStop(reason);
    const task = stop.catch(() => undefined);
    this.stopping.add(task);
    void task.finally(() => this.stopping.delete(task));
    return task;
  }
}

export function createLspManager(opts?: LspManagerOptions): LspManager {
  return new LspManager(opts);
}

const defaultManager = new LspManager();
export const touch = (input: TouchInput): void => defaultManager.touch(input);
export const before = (input: BeforeInput): Promise<BaselineToken | null> => defaultManager.before(input);
export const after = (token: BaselineToken | null | undefined, input: AfterInput): Promise<NewDiagnosticsResult | null> =>
  defaultManager.after(token, input);
export const filesChanged = (root: string, changes: readonly FileChange[]): void => defaultManager.filesChanged(root, changes);
export const stopServer = (name: string, root: string, reason?: string): Promise<void> => defaultManager.stopServer(name, root, reason);
export const status = (): LspServerStatus[] => defaultManager.status();
export const closeLanguageServers = (): Promise<void> => defaultManager.close();
