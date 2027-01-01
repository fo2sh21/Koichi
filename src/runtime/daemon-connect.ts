import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { connectLocal, connectStreams, requireLocalCredential } from "../client/transports.ts";
import { ClientRpcError, type ClientInfo, type DaemonClient } from "../client/types.ts";
import { defaultStateDir } from "../core/state-dir.ts";
import { isCompiled } from "./compiled.ts";
import { KOICHI_VERSION } from "./version.ts";
import { ERROR_CODES } from "../protocol/errors.ts";
import { daemonLogPath } from "../daemon/daemon-log.ts";
import { readDaemonEndpoint } from "../daemon/endpoint.ts";
import type { Credential } from "../daemon/auth/credential.ts";

const CLI_PATH = fileURLToPath(new URL("./cli.ts", import.meta.url));
const CLIENT_INFO: ClientInfo = { name: "koichi-exec", version: KOICHI_VERSION, kind: "agent" };

function serveArgv(extra: readonly string[]): string[] {
  if (isCompiled()) return ["serve", ...extra];
  return [CLI_PATH, "serve", ...extra];
}

function rethrowAuthError(e: unknown): void {
  if (e instanceof ClientRpcError && e.code !== ERROR_CODES.not_found) throw e;
}

export interface ConnectDaemonOptions {
  startWithCredential?: boolean;
}

async function startDaemonAndConnect(
  stateDir: string | undefined,
  info: ClientInfo,
  credential: Credential | undefined,
): Promise<DaemonClient> {
  const child = spawn(
    process.execPath,
    serveArgv(["--state-dir", stateDir ?? defaultStateDir(), "--idle-exit-ms", "60000"]),
    { detached: true, stdio: "ignore" },
  );
  child.on("error", () => undefined);
  child.unref();
  const deadline = Date.now() + 10000;
  for (;;) {
    if (readDaemonEndpoint(stateDir) !== null) {
      try {
        return credential !== undefined
          ? await connectLocal({ stateDir, credential }, info)
          : await connectLocal({ stateDir }, info);
      } catch (e) {
        rethrowAuthError(e);
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`exec: could not connect to daemon; its log is at ${daemonLogPath(stateDir)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function connectDaemon(
  stateDir: string | undefined,
  noDaemon: boolean,
  credential: Credential | undefined,
  onChild: (child: ChildProcess) => void,
  info: ClientInfo = CLIENT_INFO,
  options: ConnectDaemonOptions = {},
): Promise<DaemonClient> {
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
      throw new Error("exec: failed to start private daemon");
    }
    if (credential !== undefined) {
      return connectStreams(child.stdout, child.stdin, info, { credential });
    }
    const resolved = stateDir ?? defaultStateDir();
    return connectStreams(child.stdout, child.stdin, info, {
      credential: () => requireLocalCredential(resolved),
    });
  }
  if (credential !== undefined) {
    if (options.startWithCredential !== true) {
      return connectLocal({ stateDir, credential }, info);
    }
    try {
      return await connectLocal({ stateDir, credential }, info);
    } catch (e) {
      rethrowAuthError(e);
    }
    return await startDaemonAndConnect(stateDir, info, credential);
  }
  try {
    return await connectLocal({ stateDir }, info);
  } catch (e) {
    rethrowAuthError(e);
  }
  return await startDaemonAndConnect(stateDir, info, undefined);
}
