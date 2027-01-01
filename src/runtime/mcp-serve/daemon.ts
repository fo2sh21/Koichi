import type { ChildProcess } from "node:child_process";
import type { ClientInfo, DaemonClient } from "../../client/types.ts";
import type { Credential } from "../../daemon/auth/credential.ts";
import { EventParams } from "../../protocol/events.ts";
import { connectDaemon } from "../daemon-connect.ts";
import { SessionView } from "./session-view.ts";

export interface SessionTracker {
  readonly sessionId: string;
  readonly generation: number;
  readonly view: SessionView;
  caughtUp: boolean;
  error: Error | null;
  readonly waiters: Set<() => void>;
  version: number;
}

interface ConnectDaemonFn {
  (
    stateDir: string | undefined,
    noDaemon: boolean,
    credential: Credential | undefined,
    onChild: (child: ChildProcess) => void,
    info?: ClientInfo,
    onNote?: (message: string) => void,
    options?: { startWithCredential?: boolean },
  ): Promise<DaemonClient>;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function connectErrorMessage(e: unknown): string {
  const raw = messageOf(e);
  if (/authentication failed|unauthorized|client revoked|unknown client/i.test(raw)) {
    return `cannot connect to the daemon: the program is disconnected or was revoked (${raw})`;
  }
  return `cannot connect to the daemon: ${raw}`;
}

export class DaemonConnection {
  private readonly stateDir: string;
  private readonly credential: Credential;
  private readonly info: ClientInfo;
  private readonly connect: ConnectDaemonFn;
  private client: DaemonClient | null = null;
  private connecting: Promise<DaemonClient> | null = null;
  private generation = 0;
  private closing = false;
  private closedReason: string | null = null;
  private readonly trackers = new Map<string, SessionTracker>();

  constructor(opts: { stateDir: string; credential: Credential; info: ClientInfo; connect?: ConnectDaemonFn }) {
    this.stateDir = opts.stateDir;
    this.credential = opts.credential;
    this.info = opts.info;
    this.connect = opts.connect ?? connectDaemon;
  }

  async ensureClient(): Promise<DaemonClient> {
    if (this.closing) throw new Error("the server is closing");
    if (this.client !== null) return this.client;
    if (this.connecting !== null) return await this.connecting;
    const opening = this.open();
    this.connecting = opening;
    const clear = (): void => {
      if (this.connecting === opening) this.connecting = null;
    };
    opening.then(clear, clear);
    return await opening;
  }

  private async open(): Promise<DaemonClient> {
    let client: DaemonClient;
    try {
      client = await this.connect(
        this.stateDir,
        false,
        this.credential,
        () => undefined,
        this.info,
        undefined,
        { startWithCredential: true },
      );
    } catch (e) {
      throw new Error(connectErrorMessage(e));
    }
    if (this.closing) {
      await client.close().catch(() => undefined);
      throw new Error("the server is closing");
    }
    this.generation += 1;
    const generation = this.generation;
    this.client = client;
    this.closedReason = null;
    this.startPump(client, generation);
    void client.closed.then(() => {
      this.onConnectionClosed(client, generation);
    });
    return client;
  }

  private startPump(client: DaemonClient, generation: number): void {
    void (async () => {
      try {
        for await (const notification of client.notifications()) {
          if (this.closing || this.generation !== generation) return;
          if (notification.method !== "event") continue;
          const parsed = EventParams.safeParse(notification.params);
          if (!parsed.success) continue;
          const tracker = this.trackers.get(parsed.data.sessionId);
          if (!tracker || tracker.generation !== generation) continue;
          tracker.view.apply(parsed.data.item, parsed.data.cursor);
          this.notifyTracker(tracker);
        }
      } catch {}
    })();
  }

  private onConnectionClosed(client: DaemonClient, generation: number): void {
    if (this.client !== client || this.generation !== generation) return;
    this.client = null;
    this.closedReason = "connection to the daemon was closed";
    for (const tracker of this.trackers.values()) {
      if (tracker.generation !== generation) continue;
      tracker.caughtUp = false;
      this.notifyTracker(tracker);
    }
  }

  private notifyTracker(tracker: SessionTracker): void {
    tracker.version += 1;
    const waiters = [...tracker.waiters];
    tracker.waiters.clear();
    for (const wake of waiters) wake();
  }

  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    const client = await this.ensureClient();
    try {
      return await client.request<T>(method, params);
    } catch (e) {
      if (this.client !== client) throw new Error(this.closedReason ?? "connection to the daemon was closed");
      if (/connection (is )?closed/i.test(messageOf(e))) throw new Error("connection to the daemon was closed");
      throw e;
    }
  }

  async ensureSession(sessionId: string): Promise<SessionTracker> {
    const client = await this.ensureClient();
    const generation = this.generation;
    const existing = this.trackers.get(sessionId);
    if (existing && existing.generation === generation) {
      await this.waitCaughtUp(existing);
      return existing;
    }
    const tracker: SessionTracker = {
      sessionId,
      generation,
      view: new SessionView(),
      caughtUp: false,
      error: null,
      waiters: new Set(),
      version: 0,
    };
    this.trackers.set(sessionId, tracker);
    try {
      await this.subscribeTracker(client, tracker);
    } catch (e) {
      const error = this.client !== client
        ? new Error(this.closedReason ?? "connection to the daemon was closed")
        : e instanceof Error ? e : new Error(String(e));
      tracker.error = error;
      if (this.trackers.get(sessionId) === tracker) this.trackers.delete(sessionId);
      this.notifyTracker(tracker);
      throw error;
    }
    return tracker;
  }

  private async subscribeTracker(client: DaemonClient, tracker: SessionTracker): Promise<void> {
    const generation = tracker.generation;
    await client.request("sessions.subscribe", { sessionId: tracker.sessionId, fromCursor: 0 });
    this.assertLive(client, generation);
    await client.request("session.read", { sessionId: tracker.sessionId });
    this.assertLive(client, generation);
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.assertLive(client, generation);
    tracker.caughtUp = true;
    this.notifyTracker(tracker);
  }

  private async waitCaughtUp(tracker: SessionTracker): Promise<void> {
    while (!tracker.caughtUp) {
      if (tracker.error !== null) throw tracker.error;
      this.assertTrackerLive(tracker);
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          tracker.waiters.delete(wake);
          resolve();
        };
        tracker.waiters.add(wake);
      });
    }
  }

  private assertLive(client: DaemonClient, generation: number): void {
    if (this.client !== client || this.generation !== generation) {
      throw new Error(this.closedReason ?? "connection to the daemon was closed");
    }
  }

  assertTrackerLive(tracker: SessionTracker): void {
    if (!this.closing && this.generation === tracker.generation && this.client !== null) return;
    throw new Error(this.closedReason ?? "connection to the daemon was closed");
  }

  async waitForEvent(tracker: SessionTracker, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    this.assertTrackerLive(tracker);
    if (timeoutMs <= 0) return;
    if (signal?.aborted) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        tracker.waiters.delete(wake);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const wake = (): void => finish();
      const timer = setTimeout(finish, timeoutMs);
      signal?.addEventListener("abort", finish, { once: true });
      tracker.waiters.add(wake);
    });
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.closedReason = "the server is closing";
    const client = this.client;
    this.client = null;
    this.generation += 1;
    for (const tracker of this.trackers.values()) this.notifyTracker(tracker);
    this.trackers.clear();
    if (client !== null) await client.close().catch(() => undefined);
  }
}
