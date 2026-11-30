import { spawn, type ChildProcess } from "node:child_process";

interface Pending {
  method: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function frame(body: string): Buffer {
  const payload = Buffer.from(body, "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`, "ascii"), payload]);
}

export class LspClient {
  private proc: ChildProcess;
  private nextId = 0;
  private requests = 0;
  private pending = new Map<number | string, Pending>();
  private buf = Buffer.alloc(0);
  stderrText = "";

  constructor(cmd: string, args: string[], cwd: string, env: Record<string, string | undefined>) {
    this.proc = spawn(cmd, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout!.on("data", (c: Buffer) => this.onData(c));
    this.proc.stderr!.on("data", (c: Buffer) => {
      this.stderrText += c.toString("utf8").slice(0, 4000);
    });
    this.proc.on("exit", () => this.failAll(new Error("lsp server exited")));
    this.proc.on("error", (e) => this.failAll(e));
  }

  private failAll(e: Error): void {
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.reject(e);
    }
  }

  private reply(id: number | string, result: unknown): void {
    this.proc.stdin!.write(frame(JSON.stringify({ jsonrpc: "2.0", id, result })));
  }

  private handle(obj: { id?: unknown; method?: string; result?: unknown; error?: unknown }): void {
    const id = typeof obj.id === "number" || typeof obj.id === "string" ? obj.id : undefined;
    if (id !== undefined && typeof obj.method === "string") {
      if (obj.method === "workspace/configuration") this.reply(id, []);
      else if (obj.method === "client/registerCapability") this.reply(id, null);
      else this.proc.stdin!.write(frame(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "unsupported" } })));
      return;
    }
    if (id !== undefined) {
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      clearTimeout(p.timer);
      if (obj.error !== undefined && obj.error !== null) {
        p.reject(new Error(`lsp ${p.method} failed: ${JSON.stringify(obj.error).slice(0, 300)}`));
      } else {
        p.resolve(obj.result ?? null);
      }
    }
  }

  private onData(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const h = this.buf.indexOf("\r\n\r\n");
      if (h < 0) return;
      const m = /Content-Length:\s*(\d+)/i.exec(this.buf.subarray(0, h).toString("ascii"));
      if (!m) {
        this.buf = this.buf.subarray(h + 4);
        continue;
      }
      const n = Number(m[1]);
      if (this.buf.length < h + 4 + n) return;
      const body = this.buf.subarray(h + 4, h + 4 + n).toString("utf8");
      this.buf = this.buf.subarray(h + 4 + n);
      try {
        this.handle(JSON.parse(body) as { id?: number; method?: string });
      } catch {
        continue;
      }
    }
  }

  request(method: string, params: unknown): Promise<unknown> {
    const ms = this.requests < 2 ? 60000 : 15000;
    const id = ++this.nextId;
    this.requests += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`lsp ${method} timed out after ${ms} ms`));
      }, ms);
      if (typeof timer.unref === "function") timer.unref();
      this.pending.set(id, { method, resolve: (v) => resolve(v), reject, timer });
      this.proc.stdin!.write(frame(JSON.stringify({ jsonrpc: "2.0", id, method, params })));
    });
  }

  notify(method: string, params: unknown): void {
    this.proc.stdin!.write(frame(JSON.stringify({ jsonrpc: "2.0", method, params })));
  }

  async shutdown(): Promise<void> {
    try {
      await this.request("shutdown", null);
    } catch {
      return;
    } finally {
      try {
        this.notify("exit", null);
      } catch {
        return;
      }
    }
  }

  kill(): void {
    try {
      this.proc.kill();
    } catch {
      return;
    }
  }
}
