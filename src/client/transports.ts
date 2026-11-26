import { ERROR_CODES } from "../protocol/errors.ts";
import { connect, type Socket } from "node:net";
import { defaultKeyBackend, type KeyBackend } from "../daemon/auth/key-store.ts";
import { defaultStateDir } from "../core/state-dir.ts";
import { readDaemonEndpoint } from "../daemon/endpoint.ts";
import { handshake, type Transport } from "./connection.ts";
import type { Credential } from "../daemon/auth/credential.ts";
import { loadLocalCredential } from "./credentials.ts";
import { type ClientInfo, type ConnectOptions, type DaemonClient } from "./types.ts";
import { ClientRpcError } from "./types.ts";

function socketTransport(socket: Socket): Transport {
  return {
    send: (line: string): void => {
      socket.write(line);
    },
    onData: (cb: (chunk: Buffer) => void): void => {
      socket.on("data", cb);
    },
    onClose: (cb: () => void): void => {
      socket.on("close", cb);
    },
    destroy: (): void => {
      socket.destroy();
    },
  };
}

export function connectSocket(
  endpoint: string,
  info: ClientInfo,
  opts?: ConnectOptions,
): Promise<DaemonClient> {
  return new Promise<DaemonClient>((resolve, reject) => {
    const socket = connect(endpoint);
    socket.once("connect", () => {
      socket.removeListener("error", onErr);
      socket.on("error", () => {});
      void handshake(socketTransport(socket), info, opts).then(resolve, (e: unknown) => {
        try {
          socket.destroy();
        } catch {}
        reject(e);
      });
    });
    function onErr(e: unknown): void {
      reject(e);
    }
    socket.once("error", onErr);
  });
}

export function connectStreams(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  info: ClientInfo,
  opts?: ConnectOptions,
): Promise<DaemonClient> {
  const transport: Transport = {
    send: (line: string): void => {
      output.write(line);
    },
    onData: (cb: (chunk: Buffer) => void): void => {
      input.on("data", cb);
    },
    onClose: (cb: () => void): void => {
      input.on("close", cb);
      input.on("end", cb);
      output.on("close", cb);
    },
    destroy: (): void => {
      try {
        (input as unknown as { destroy?: () => void }).destroy?.();
      } catch {}
      try {
        output.end();
      } catch {}
    },
  };
  return handshake(transport, info, { allowUnidentifiedDaemon: true, ...opts });
}

export interface ConnectLocalOptions extends ConnectOptions {
  readonly stateDir?: string;
  readonly keyBackend?: KeyBackend;
}

export async function requireLocalCredential(stateDir: string, backend?: KeyBackend): Promise<Credential> {
  const cred = await loadLocalCredential(stateDir, backend ?? (await defaultKeyBackend()));
  if (cred === null) throw new ClientRpcError(ERROR_CODES.unauthorized, "no local credential for this daemon");
  return cred;
}

export async function connectLocal(opts: ConnectLocalOptions, info: ClientInfo): Promise<DaemonClient> {
  const endpoint = readDaemonEndpoint(opts.stateDir);
  if (endpoint === null) {
    throw new ClientRpcError(ERROR_CODES.not_found, "no daemon running for this state dir");
  }
  if (opts.credential !== undefined) {
    return connectSocket(endpoint, info, {
      credential: opts.credential,
      ...(opts.allowUnidentifiedDaemon !== undefined ? { allowUnidentifiedDaemon: opts.allowUnidentifiedDaemon } : {}),
    });
  }
  const stateDir = opts.stateDir ?? defaultStateDir();
  return connectSocket(endpoint, info, {
    credential: () => requireLocalCredential(stateDir, opts.keyBackend),
  });
}
