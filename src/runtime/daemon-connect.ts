import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { connectLocal, connectStreams, requireLocalCredential } from "../client/transports.ts";
import { ClientRpcError, type ClientInfo, type DaemonClient } from "../client/types.ts";
import { defaultStateDir } from "../core/state-dir.ts";
import { isCompiled } from "./compiled.ts";
import { KOICHI_VERSION } from "./version.ts";
import { ERROR_CODES } from "../protocol/errors.ts";
import { daemonLogPath } from "../daemon/daemon-log.ts";
import { isDaemonLockRecordLive, readDaemonLockRecord, type DaemonLockRecord } from "../daemon/lock.ts";
import type { Credential } from "../daemon/auth/credential.ts";

const CLI_PATH = fileURLToPath(new URL("./cli.ts", import.meta.url));
const CLIENT_INFO: ClientInfo = { name: "koichi-exec", version: KOICHI_VERSION, kind: "agent" };
const WAIT_LIMIT_MS = 120000;
const NOTE_AFTER_MS = 3000;
const HOLDER_UNRESPONSIVE_MS = 15000;
const POLL_MS = 100;

export class DaemonConnectError extends Error {}

export interface DaemonConnectOptions {
  readonly startWithCredential?: boolean;
  readonly now?: () => number;
  readonly spawn?: typeof spawn;
  readonly delay?: (ms: number) => Promise<void>;
}

function serveArgv(extra: readonly string[]): string[] {
  if (isCompiled()) return ["serve", ...extra];
  return [CLI_PATH, "serve", ...extra];
}

function rethrowAuthError(e: unknown): void {
  if (e instanceof ClientRpcError && e.code !== ERROR_CODES.not_found) throw e;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function readLiveHolder(stateDir: string | undefined, child: ChildProcess, exited: boolean): DaemonLockRecord | null {
  const found = readDaemonLockRecord(stateDir);
  if (found === null) return null;
  if (!exited && found.record.pid === child.pid) return found.record;
  return isDaemonLockRecordLive(found.record) ? found.record : null;
}

function childError(state: { spawnError: Error | null }): Error | null {
  return state.spawnError;
}

function privateHolderError(holder: DaemonLockRecord): DaemonConnectError {
  return new DaemonConnectError(
    `A private Koichi (process ${holder.pid}, started with --no-daemon) is using this state folder. Close it or use another --state-dir.`,
  );
}

function rejectPrivateHolder(stateDir: string | undefined): void {
  const found = readDaemonLockRecord(stateDir);
  if (found === null || found.record.endpoint !== "stdio") return;
  if (isDaemonLockRecordLive(found.record)) throw privateHolderError(found.record);
}

export async function connectDaemon(
  stateDir: string | undefined,
  noDaemon: boolean,
  credential: Credential | undefined,
  onChild: (child: ChildProcess) => void,
  info: ClientInfo = CLIENT_INFO,
  onNote?: (message: string) => void,
  options: DaemonConnectOptions = {},
): Promise<DaemonClient> {
  rejectPrivateHolder(stateDir);
  if (noDaemon) {
    const child = spawn(process.execPath, serveArgv(["--stdio", "--state-dir", stateDir ?? defaultStateDir()]), {
      stdio: ["pipe", "pipe", "ignore"],
    });
    child.on("error", () => undefined);
    onChild(child);
    if (!child.stdout || !child.stdin) {
      try {
        child.kill();
      } catch {}
      throw new DaemonConnectError("Could not start a private Koichi (--no-daemon).");
    }
    if (credential !== undefined) {
      return connectStreams(child.stdout, child.stdin, info, { credential });
    }
    const resolved = stateDir ?? defaultStateDir();
    return connectStreams(child.stdout, child.stdin, info, {
      credential: () => requireLocalCredential(resolved),
    });
  }
  const target = credential !== undefined ? { stateDir, credential } : { stateDir };
  if (credential !== undefined && options.startWithCredential !== true) {
    return connectLocal(target, info);
  }
  try {
    return await connectLocal(target, info);
  } catch (e) {
    rethrowAuthError(e);
  }
  return await startDaemonAndConnect(stateDir, info, credential, onNote, options);
}

async function startDaemonAndConnect(
  stateDir: string | undefined,
  info: ClientInfo,
  credential: Credential | undefined,
  onNote: ((message: string) => void) | undefined,
  options: DaemonConnectOptions,
): Promise<DaemonClient> {
  rejectPrivateHolder(stateDir);
  const now = options.now ?? Date.now;
  const delay =
    options.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const spawnFn = options.spawn ?? spawn;
  const logPath = daemonLogPath(stateDir);
  const waitStart = now();
  const deadline = waitStart + WAIT_LIMIT_MS;
  let child: ChildProcess;
  try {
    child = spawnFn(
      process.execPath,
      serveArgv(["--state-dir", stateDir ?? defaultStateDir(), "--idle-exit-ms", "60000"]),
      { detached: true, stdio: "ignore" },
    );
  } catch (e) {
    throw new DaemonConnectError(
      `Could not start Koichi's background process: ${errorMessage(e)}. Check the log at ${logPath}.`,
    );
  }
  const childState: { exited: boolean; exitedAt: number; spawnError: Error | null } = {
    exited: false,
    exitedAt: 0,
    spawnError: null,
  };
  const onExit = (): void => {
    childState.exited = true;
    childState.exitedAt = now();
  };
  const onError = (e: Error): void => {
    childState.spawnError = e;
    childState.exited = true;
  };
  child.on("error", onError);
  child.once("exit", onExit);
  child.unref();
  let noted = false;
  try {
    for (;;) {
      const current = now();
      if (!noted && current - waitStart >= NOTE_AFTER_MS) {
        noted = true;
        try {
          onNote?.("Koichi is starting its background process");
        } catch {}
      }
      const spawnError = childError(childState);
      if (spawnError !== null) {
        throw new DaemonConnectError(
          `Could not start Koichi's background process: ${spawnError.message}. Check the log at ${logPath}.`,
        );
      }
      let holder = readLiveHolder(stateDir, child, childState.exited);
      if (holder === null && childState.exited) {
        holder = readLiveHolder(stateDir, child, true);
        if (holder === null) {
          throw new DaemonConnectError(`Koichi stopped while starting. Check the log at ${logPath} and try again.`);
        }
      }
      if (holder !== null && holder.endpoint === "stdio") {
        throw privateHolderError(holder);
      }
      if (holder !== null) {
        try {
          return await connectLocal(credential !== undefined ? { stateDir, credential } : { stateDir }, info);
        } catch (e) {
          rethrowAuthError(e);
        }
      }
      const after = now();
      if (
        holder !== null &&
        childState.exited &&
        after - childState.exitedAt >= HOLDER_UNRESPONSIVE_MS
      ) {
        throw new DaemonConnectError(
          `Koichi is running but not answering. Close the stuck background process and try again; its log is at ${logPath}.`,
        );
      }
      if (after >= deadline) {
        throw new DaemonConnectError(`Koichi did not start in time. Check the log at ${logPath} and try again.`);
      }
      await delay(POLL_MS);
    }
  } finally {
    child.off("exit", onExit);
    child.off("error", onError);
    child.on("error", () => undefined);
  }
}
