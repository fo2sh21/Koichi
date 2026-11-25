import { chmodSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";

export interface Channel {
  readonly kind: "socket" | "stdio";
  send(line: string): void;
  bufferedBytes(): number;
  onData(cb: (chunk: Buffer) => void): void;
  onClose(cb: () => void): void;
  close(): void;
}

export interface DaemonListener {
  readonly endpoint: string;
  onConnection(cb: (ch: Channel) => void): void;
  close(): Promise<void>;
}

class SocketChannel implements Channel {
  readonly kind = "socket" as const;
  private readonly socket: Socket;
  private dataCb: ((chunk: Buffer) => void) | null = null;
  private readonly closeCbs: Array<() => void> = [];

  constructor(socket: Socket) {
    this.socket = socket;
    this.socket.on("data", (chunk: Buffer) => {
      this.dataCb?.(chunk);
    });
    this.socket.on("error", () => {});
    this.socket.on("close", () => {
      for (const cb of this.closeCbs) cb();
    });
  }

  send(line: string): void {
    this.socket.write(line);
  }

  bufferedBytes(): number {
    return this.socket.writableLength ?? 0;
  }

  onData(cb: (chunk: Buffer) => void): void {
    this.dataCb = cb;
  }

  onClose(cb: () => void): void {
    this.closeCbs.push(cb);
  }

  close(): void {
    this.socket.destroy();
  }
}

class StdioChannel implements Channel {
  readonly kind = "stdio" as const;
  private dataCb: ((chunk: Buffer) => void) | null = null;
  private readonly closeCbs: Array<() => void> = [];
  private readonly stdin: NodeJS.ReadStream;
  private readonly stdout: NodeJS.WriteStream;
  private closed = false;
  private ended = false;

  constructor(stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream) {
    this.stdin = stdin;
    this.stdout = stdout;
    this.stdin.on("data", (chunk: Buffer) => {
      this.dataCb?.(chunk);
    });
    const fire = (): void => {
      if (this.ended) return;
      this.ended = true;
      for (const cb of this.closeCbs) cb();
    };
    this.stdin.on("close", fire);
    this.stdin.on("end", fire);
    this.stdout.on("error", fire);
  }

  send(line: string): void {
    this.stdout.write(line);
  }

  bufferedBytes(): number {
    return this.stdout.writableLength ?? 0;
  }

  onData(cb: (chunk: Buffer) => void): void {
    this.dataCb = cb;
  }

  onClose(cb: () => void): void {
    this.closeCbs.push(cb);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.stdin.pause();
    } catch {}
  }
}

export function createSocketChannel(socket: Socket): Channel {
  return new SocketChannel(socket);
}

export function createStdioChannel(
  stdin: NodeJS.ReadStream = process.stdin,
  stdout: NodeJS.WriteStream = process.stdout,
): Channel {
  return new StdioChannel(stdin, stdout);
}

export function isPipeEndpoint(endpoint: string): boolean {
  return endpoint.startsWith("\\\\.\\pipe\\");
}

export function listenDaemon(endpoint: string): Promise<DaemonListener> {
  return new Promise<DaemonListener>((resolve, reject) => {
    const server: Server = createServer();
    let handler: ((ch: Channel) => void) | null = null;
    server.on("connection", (socket: Socket) => {
      if (handler) handler(new SocketChannel(socket));
      else socket.destroy();
    });
    server.once("error", (e) => {
      reject(e);
    });
    const onListening = (): DaemonListener => {
      if (!isPipeEndpoint(endpoint)) {
        try {
          chmodSync(endpoint, 0o600);
        } catch {}
      }
      return {
        endpoint,
        onConnection(cb: (ch: Channel) => void): void {
          handler = cb;
        },
        close(): Promise<void> {
          return new Promise<void>((done) => {
            server.close(() => {
              if (!isPipeEndpoint(endpoint)) {
                try {
                  unlinkSync(endpoint);
                } catch {}
              }
              done();
            });
          });
        },
      };
    };
    if (!isPipeEndpoint(endpoint)) {
      try {
        unlinkSync(endpoint);
      } catch {}
    }
    server.listen(endpoint, () => {
      server.removeAllListeners("error");
      resolve(onListening());
    });
  });
}
