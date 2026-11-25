import { ERROR_CODES } from "../protocol/errors.ts";
import { connect, type Socket } from "node:net";
import { readDaemonEndpoint } from "../daemon/endpoint.ts";
import { handshake, type Transport } from "./connection.ts";
import { type ClientInfo, type DaemonClient } from "./types.ts";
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

export function connectSocket(endpoint: string, info: ClientInfo): Promise<DaemonClient> {
  return new Promise<DaemonClient>((resolve, reject) => {
    const socket = connect(endpoint);
    socket.once("connect", () => {
      socket.removeListener("error", onErr);
      socket.on("error", () => {});
      void handshake(socketTransport(socket), info).then(resolve, (e: unknown) => {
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
  return handshake(transport, info);
}

export async function connectLocal(opts: { stateDir?: string }, info: ClientInfo): Promise<DaemonClient> {
  const endpoint = readDaemonEndpoint(opts.stateDir);
  if (endpoint === null) {
    throw new ClientRpcError(ERROR_CODES.not_found, "no daemon running for this state dir");
  }
  return connectSocket(endpoint, info);
}
