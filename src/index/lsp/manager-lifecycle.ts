import { LspClient } from "./client.ts";
import { projectProgramDigest } from "./project-typescript.ts";
import {
  syncOpenDocs,
  type FileChange,
  type LspFailedEvent,
  type ServerEntry,
  type TimerHandle,
} from "./manager-docs.ts";

export interface LifecycleHost {
  readonly now: () => number;
  readonly setTimer: (fn: () => void, ms: number) => TimerHandle;
  readonly startLimitMs: number;
  readonly shutdownTimeoutMs: number;
  readonly maxRestarts: number;
  readonly backoffMs: (attempt: number) => number;
  readonly onEvent?: (event: LspFailedEvent) => void;
  readonly entries: Map<string, ServerEntry>;
  readonly restartCounts: Map<string, number>;
  readonly stopping: Set<Promise<void>>;
  isClosed(): boolean;
  ensureRoom(exclude?: ServerEntry): boolean;
  rememberFailedSpec(entry: ServerEntry): void;
  resetIdleTimer(entry: ServerEntry): void;
  clearIdleTimer(entry: ServerEntry): void;
  sendWatchedChanges(entry: ServerEntry, client: LspClient, changes: readonly FileChange[]): void;
}

export function launchEntry(host: LifecycleHost, entry: ServerEntry): void {
  entry.state = "starting";
  entry.intentionalStop = false;
  if (host.stopping.size > 0) {
    const wait = Promise.all([...host.stopping]);
    void wait.then(() => {
      try {
        if (
          host.isClosed() ||
          entry.intentionalStop ||
          host.entries.get(entry.key) !== entry ||
          entry.state !== "starting"
        ) {
          return;
        }
        if (host.stopping.size > 0) {
          launchEntry(host, entry);
          return;
        }
        spawnClient(host, entry);
      } catch (err) {
        recordEntryFailure(host, entry, err instanceof Error ? err.message : String(err));
      }
    });
    return;
  }
  spawnClient(host, entry);
}

function projectProgramUnchanged(entry: ServerEntry): boolean {
  if (entry.spec.resolved.fromProject !== true) return true;
  const expected = entry.spec.resolved.digest;
  if (expected === undefined) return false;
  try {
    return projectProgramDigest(entry.spec.resolved.program) === expected;
  } catch {
    return false;
  }
}

function spawnClient(host: LifecycleHost, entry: ServerEntry): void {
  if (!projectProgramUnchanged(entry)) {
    entry.intentionalStop = true;
    entry.state = "stopped";
    host.clearIdleTimer(entry);
    host.entries.delete(entry.key);
    host.restartCounts.delete(entry.key);
    return;
  }
  entry.consecutiveTimeouts = 0;
  entry.firstTimeoutAt = null;
  entry.lastOutputAt = host.now();
  entry.lastProgressAt = null;
  let client: LspClient;
  try {
    client = new LspClient({
      file: entry.spec.resolved.file,
      args: entry.spec.resolved.args,
      projectRoot: entry.root,
      stateDir: entry.spec.stateDir,
      env: entry.spec.env,
      startLimitMs: host.startLimitMs,
      shutdownTimeoutMs: host.shutdownTimeoutMs,
      onAnswered: () => {
        entry.consecutiveTimeouts = 0;
        entry.firstTimeoutAt = null;
      },
      onOutput: () => {
        entry.lastOutputAt = host.now();
      },
      onProgress: () => {
        entry.lastProgressAt = host.now();
      },
      onExit: (reason) => handleClientExit(host, entry, client, reason),
    });
  } catch (err) {
    recordEntryFailure(host, entry, err instanceof Error ? err.message : String(err));
    return;
  }
  entry.client = client;
  void client.initialize().then(
    () => {
      try {
        if (entry.client !== client || entry.intentionalStop || host.isClosed()) {
          void client.close().catch(() => undefined);
          return;
        }
        entry.state = "ready";
        entry.lastUsedAt = host.now();
        host.resetIdleTimer(entry);
        for (const doc of entry.docs.values()) doc.openedOnClient = false;
        if (entry.pendingChanges.length > 0) {
          const pending = entry.pendingChanges.splice(0);
          host.sendWatchedChanges(entry, client, pending);
        }
        syncOpenDocs(entry, client);
      } catch (err) {
        if (entry.client === client && !entry.intentionalStop) {
          void client.forceStop(err instanceof Error ? err.message : String(err)).catch(() => undefined);
        }
      }
    },
    (err) => {
      if (entry.client === client && !entry.intentionalStop) {
        void client.forceStop(err instanceof Error ? err.message : String(err)).catch(() => undefined);
      }
    },
  );
}

function handleClientExit(host: LifecycleHost, entry: ServerEntry, client: LspClient, reason: string): void {
  if (entry.client !== client) return;
  entry.client = null;
  host.clearIdleTimer(entry);
  if (entry.intentionalStop || host.isClosed()) {
    entry.state = "stopped";
    return;
  }
  recordEntryFailure(host, entry, reason);
}

function recordEntryFailure(host: LifecycleHost, entry: ServerEntry, reason: string): void {
  entry.restarts++;
  host.restartCounts.set(entry.key, entry.restarts);
  entry.lastError = reason;
  if (entry.restarts > host.maxRestarts) {
    entry.state = "failed";
    host.rememberFailedSpec(entry);
    host.onEvent?.({ type: "failed", name: entry.spec.row.name, root: entry.root, reason, restarts: entry.restarts });
    return;
  }
  entry.state = "backoff";
  entry.backoffTimer = host.setTimer(() => {
    try {
      entry.backoffTimer = null;
      if (host.isClosed() || entry.intentionalStop || entry.state !== "backoff") return;
      if (!host.ensureRoom(entry)) {
        host.entries.delete(entry.key);
        entry.state = "stopped";
        return;
      }
      launchEntry(host, entry);
    } catch (err) {
      recordEntryFailure(host, entry, err instanceof Error ? err.message : String(err));
    }
  }, host.backoffMs(entry.restarts));
}
