import { norm } from "../../tools/contracts.ts";
import { canonicalFloorChecker } from "../../tools/path-policy.ts";
import { readIndexable } from "../listing.ts";
import { LspClient } from "./client.ts";
import type { NewDiagnosticsResult } from "./diff.ts";
import {
  CHANGE_TYPE_CODE,
  closeDoc,
  relInsideRoot,
  sameLaunchSpec,
  sendDocState,
  serverKeyOf,
  supportsExt,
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
} from "./manager-docs.ts";
import { launchEntry, type LifecycleHost } from "./manager-lifecycle.ts";
import { runAfter, runBefore, type QueryConfig } from "./manager-query.ts";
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
const DEFAULT_SIBLING_SETTLE_MS = 300;
const DEFAULT_START_LIMIT_MS = 15_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 500;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_EVICT_AFTER_MS = 60_000;
const DEFAULT_HANG_MS = 60_000;
const DEFAULT_MAX_RESTARTS = 3;
const DEFAULT_TIMEOUT_LIMIT = 3;
const MAX_FILES_CHANGED = 1000;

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
  private readonly startLimitMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly evictAfterMs: number;
  private readonly maxRestarts: number;
  private readonly backoffMs: (attempt: number) => number;
  private readonly onEvent?: (event: LspFailedEvent) => void;
  private readonly queryConfig: QueryConfig;
  private readonly entries = new Map<string, ServerEntry>();
  private readonly restartCounts = new Map<string, number>();
  private readonly lastSpecs = new Map<string, LspLaunchSpec>();
  private readonly stopping = new Set<Promise<void>>();
  private nextTokenId = 0;
  private nextEntryId = 0;
  private closed = false;

  constructor(opts: LspManagerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? defaultSetTimer;
    this.clearTimer = opts.clearTimer ?? defaultClearTimer;
    this.maxServers = opts.maxServers ?? DEFAULT_MAX_SERVERS;
    this.startLimitMs = opts.startLimitMs ?? DEFAULT_START_LIMIT_MS;
    this.shutdownTimeoutMs = opts.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.evictAfterMs = opts.evictAfterMs ?? DEFAULT_EVICT_AFTER_MS;
    this.maxRestarts = opts.maxRestarts ?? DEFAULT_MAX_RESTARTS;
    this.backoffMs = opts.backoffMs ?? defaultBackoff;
    this.onEvent = opts.onEvent;
    this.queryConfig = {
      now: this.now,
      maxOpenDocs: opts.maxOpenDocs ?? DEFAULT_MAX_OPEN_DOCS,
      beforeTimeoutMs: opts.beforeTimeoutMs ?? DEFAULT_BEFORE_TIMEOUT_MS,
      afterTimeoutMs: opts.afterTimeoutMs ?? DEFAULT_AFTER_TIMEOUT_MS,
      siblingSettleMs: opts.siblingSettleMs ?? DEFAULT_SIBLING_SETTLE_MS,
      timeoutLimit: opts.consecutiveTimeoutLimit ?? DEFAULT_TIMEOUT_LIMIT,
      hangMs: opts.hangMs ?? DEFAULT_HANG_MS,
      nextTokenId: () => ++this.nextTokenId,
    };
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
      if (entry && !sameLaunchSpec(entry.spec, input.server)) {
        this.restartCounts.delete(key);
        this.lastSpecs.delete(key);
        void this.disposeEntry(entry, "launch spec changed", true);
        entry = undefined;
      }
      if (entry?.state === "failed") return;
      if (!entry) {
        const knownSpec = this.lastSpecs.get(key);
        if (knownSpec && !sameLaunchSpec(knownSpec, input.server)) {
          this.restartCounts.delete(key);
          this.lastSpecs.delete(key);
        }
        if ((this.restartCounts.get(key) ?? 0) > this.maxRestarts) return;
        if (!this.ensureRoom()) return;
        entry = {
          id: ++this.nextEntryId,
          key,
          spec: input.server,
          root: rootReal,
          floor,
          state: "stopped",
          client: null,
          docs: new Map(),
          pendingChanges: [],
          restarts: this.restartCounts.get(key) ?? 0,
          consecutiveTimeouts: 0,
          firstTimeoutAt: null,
          lastOutputAt: this.now(),
          inFlight: 0,
          lastUsedAt: this.now(),
          intentionalStop: false,
          idleTimer: null,
          backoffTimer: null,
        };
        this.entries.set(key, entry);
        trackDoc(entry, loc.rel, loc.absReal, read.text, this.now());
        launchEntry(this.lifecycleHost(), entry);
        return;
      }
      entry.lastUsedAt = this.now();
      this.resetIdleTimer(entry);
      const doc = trackDoc(entry, loc.rel, loc.absReal, read.text, this.now());
      if (entry.state === "ready" && entry.client?.isReady) {
        if (sendDocState(entry.client, doc) === "not sent") closeDoc(entry, entry.client, doc.rel);
      }
    } catch {}
  }

  async before(input: BeforeInput): Promise<BaselineToken | null> {
    try {
      if (this.closed || input.signal?.aborted) return null;
      const rootReal = canonicalRoot(input.root);
      const entry =
        input.serverName !== undefined
          ? this.entries.get(serverKeyOf(input.serverName, rootReal))
          : this.pickEntryForFile(rootReal, input.abs);
      if (!entry || entry.state !== "ready" || !entry.client?.isReady) return null;
      const loc = relInsideRoot(rootReal, input.abs, entry.floor);
      if (!loc) return null;
      return await this.withInFlight(entry, (client) => runBefore(this.queryConfig, entry, client, loc, input));
    } catch {
      return null;
    }
  }

  async after(token: BaselineToken | null | undefined, input: AfterInput): Promise<NewDiagnosticsResult | null> {
    try {
      if (!token || this.closed || input.signal?.aborted) return null;
      const entry = this.entries.get(token.serverKey);
      if (!entry || entry.id !== token.entryId || entry.state !== "ready" || !entry.client?.isReady) return null;
      if (input.serverName !== undefined && entry.spec.row.name !== input.serverName) return null;
      const loc = relInsideRoot(entry.root, input.abs, entry.floor);
      if (!loc || loc.rel !== token.editedRel) return null;
      return await this.withInFlight(entry, (client) => runAfter(this.queryConfig, entry, client, token, loc, input));
    } catch {
      return null;
    }
  }

  filesChanged(root: string, changes: readonly FileChange[]): void {
    try {
      const rootKey = norm(canonicalRoot(root));
      if (changes.length > MAX_FILES_CHANGED) {
        for (const entry of [...this.entries.values()]) {
          if (norm(entry.root) !== rootKey || entry.state === "failed") continue;
          void this.disposeEntry(entry, "many files changed", true).catch(() => undefined);
        }
        return;
      }
      for (const entry of [...this.entries.values()]) {
        if (norm(entry.root) !== rootKey) continue;
        if (entry.state === "starting") {
          if (entry.pendingChanges.length + changes.length > MAX_FILES_CHANGED) {
            entry.pendingChanges.length = 0;
            void this.disposeEntry(entry, "many files changed", true).catch(() => undefined);
            continue;
          }
          entry.pendingChanges.push(...changes);
          continue;
        }
        if (entry.state !== "ready" || !entry.client?.isReady) continue;
        this.sendWatchedChanges(entry, entry.client, changes);
      }
    } catch {}
  }

  private sendWatchedChanges(entry: ServerEntry, client: LspClient, changes: readonly FileChange[]): void {
    const valid: Array<{ abs: string; type: 1 | 2 | 3 }> = [];
    for (const change of changes) {
      const loc = relInsideRoot(entry.root, change.abs, entry.floor);
      if (!loc) continue;
      if (change.type === "deleted") closeDoc(entry, client, loc.rel);
      valid.push({ abs: loc.absReal, type: CHANGE_TYPE_CODE[change.type] });
    }
    if (valid.length > 0) client.didChangeWatchedFiles(valid);
  }

  async stopServer(name: string, root: string, reason = "stopped"): Promise<void> {
    const entry = this.entries.get(serverKeyOf(name, canonicalRoot(root)));
    if (entry) await this.disposeEntry(entry, reason, true);
  }

  async stopServersByName(name: string, reason = "stopped"): Promise<void> {
    const matches = [...this.entries.values()].filter((e) => e.spec.row.name === name);
    await Promise.all(matches.map((entry) => this.disposeEntry(entry, reason, true)));
    if (reason === "revoked") {
      const prefix = `${name}\n`;
      for (const key of [...this.restartCounts.keys()]) {
        if (key.startsWith(prefix)) this.restartCounts.delete(key);
      }
      for (const key of [...this.lastSpecs.keys()]) {
        if (key.startsWith(prefix)) this.lastSpecs.delete(key);
      }
    }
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
      file: entry.spec.resolved.file,
      args: entry.spec.resolved.args,
      ...(entry.lastError === undefined ? {} : { lastError: entry.lastError }),
      ...(entry.client ? { mode: entry.client.mode } : {}),
      lastUsedAt: entry.lastUsedAt,
    }));
  }

  async close(): Promise<void> {
    this.closed = true;
    const all = [...this.entries.values()];
    this.entries.clear();
    this.restartCounts.clear();
    this.lastSpecs.clear();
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

  private pickEntryForFile(rootReal: string, abs: string): ServerEntry | undefined {
    const rootKey = norm(rootReal);
    let best: ServerEntry | undefined;
    for (const entry of this.entries.values()) {
      if (norm(entry.root) !== rootKey || !supportsExt(entry.spec.row, abs)) continue;
      if (!best || (entry.state === "ready" && best.state !== "ready") || entry.lastUsedAt > best.lastUsedAt) best = entry;
    }
    return best;
  }

  private ensureRoom(exclude?: ServerEntry): boolean {
    const slots = [...this.entries.values()].filter(
      (e) => e !== exclude && (e.state === "starting" || e.state === "ready" || e.state === "backoff"),
    );
    if (slots.length < this.maxServers) return true;
    const victim = slots
      .filter((e) => e.inFlight === 0 && this.now() - e.lastUsedAt >= this.evictAfterMs)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
    if (!victim) return false;
    void this.disposeEntry(victim, "evicted", true);
    return true;
  }

  private lifecycleHost(): LifecycleHost {
    return {
      now: this.now,
      setTimer: this.setTimer,
      startLimitMs: this.startLimitMs,
      shutdownTimeoutMs: this.shutdownTimeoutMs,
      maxRestarts: this.maxRestarts,
      backoffMs: this.backoffMs,
      onEvent: this.onEvent,
      entries: this.entries,
      restartCounts: this.restartCounts,
      stopping: this.stopping,
      isClosed: () => this.closed,
      ensureRoom: (exclude) => this.ensureRoom(exclude),
      rememberFailedSpec: (entry) => this.lastSpecs.set(entry.key, entry.spec),
      resetIdleTimer: (entry) => this.resetIdleTimer(entry),
      clearIdleTimer: (entry) => this.clearIdleTimer(entry),
      sendWatchedChanges: (entry, client, changes) => this.sendWatchedChanges(entry, client, changes),
    };
  }

  private resetIdleTimer(entry: ServerEntry): void {
    this.clearIdleTimer(entry);
    entry.idleTimer = this.setTimer(() => {
      try {
        entry.idleTimer = null;
        if (entry.state !== "ready" || entry.inFlight > 0) return;
        if (this.now() - entry.lastUsedAt < this.idleTimeoutMs) return this.resetIdleTimer(entry);
        void this.disposeEntry(entry, "idle", true);
      } catch {}
    }, this.idleTimeoutMs);
  }

  private clearIdleTimer(entry: ServerEntry): void {
    if (entry.idleTimer === null) return;
    this.clearTimer(entry.idleTimer);
    entry.idleTimer = null;
  }

  private disposeEntry(entry: ServerEntry, reason: string, remove: boolean): Promise<void> {
    entry.intentionalStop = true;
    entry.pendingChanges.length = 0;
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
    const stop =
      reason === "closed" || reason === "idle" || reason === "evicted" || reason === "many files changed"
        ? client.close()
        : client.forceStop(reason);
    const task = stop.catch(() => undefined);
    this.stopping.add(task);
    void task.finally(() => this.stopping.delete(task));
    return task;
  }
}

export function createLspManager(opts?: LspManagerOptions): LspManager {
  return new LspManager(opts);
}

export {
  touch,
  before,
  after,
  filesChanged,
  stopServer,
  stopServersByName,
  status,
  closeLanguageServers,
  onLanguageServerEvent,
} from "./manager-default.ts";
