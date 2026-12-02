import { availableParallelism } from "node:os";
import { workerUrl } from "../runtime/compiled.ts";
import { type Extraction, extract } from "./extract.ts";

export interface ParsePool {
  parse(lang: string, text: string): Promise<Extraction>;
  close(): void;
  readonly workers: number;
}

interface Pending {
  resolve(x: Extraction): void;
  reject(e: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface Slot {
  worker: Worker;
  pending: Map<number, Pending>;
}

export function defaultWorkers(): number {
  return Math.max(1, Math.min(4, availableParallelism() - 1));
}

function inProcess(): ParsePool {
  return { parse: extract, close: () => {}, workers: 0 };
}

export function createParsePool(opts: { workers?: number; timeoutMs?: number } = {}): ParsePool {
  const n = opts.workers ?? defaultWorkers();
  if (n <= 0 || typeof Worker === "undefined") return inProcess();
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const url = workerUrl("src/index/parse-worker.ts", new URL("./parse-worker.ts", import.meta.url));
  const slots: (Slot | undefined)[] = new Array(n).fill(undefined);
  let nextId = 0;
  let turn = 0;
  let closed = false;

  const fail = (i: number, why: string): void => {
    const slot = slots[i];
    if (!slot) return;
    slots[i] = undefined;
    slot.worker.terminate();
    for (const p of slot.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(why));
    }
  };

  const spawn = (i: number): Slot => {
    const worker = new Worker(url);
    const slot: Slot = { worker, pending: new Map() };
    worker.onmessage = (ev: MessageEvent<{ id: number; result?: Extraction; error?: string }>) => {
      const p = slot.pending.get(ev.data.id);
      if (!p) return;
      slot.pending.delete(ev.data.id);
      clearTimeout(p.timer);
      if (ev.data.result) p.resolve(ev.data.result);
      else p.reject(new Error(ev.data.error ?? "parse failed"));
    };
    worker.onerror = (ev) => {
      ev.preventDefault?.();
      fail(i, `parse worker crashed: ${ev.message}`);
    };
    slots[i] = slot;
    return slot;
  };

  return {
    workers: n,
    parse(lang, text) {
      if (closed) return Promise.reject(new Error("parse pool closed"));
      const i = turn++ % n;
      const slot = slots[i] ?? spawn(i);
      const id = nextId++;
      return new Promise<Extraction>((resolve, reject) => {
        const timer = setTimeout(() => fail(i, `parse timed out after ${timeoutMs} ms`), timeoutMs);
        slot.pending.set(id, { resolve, reject, timer });
        slot.worker.postMessage({ id, lang, text });
      });
    },
    close() {
      closed = true;
      for (let i = 0; i < n; i++) fail(i, "parse pool closed");
    },
  };
}
