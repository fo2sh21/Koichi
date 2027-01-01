import { availableParallelism } from "node:os";
import { workerUrl } from "../runtime/compiled.ts";
import { type Extraction, extract } from "./extract.ts";

export interface ParsePool {
  parse(lang: string, text: string): Promise<Extraction>;
  close(): void;
  readonly workers: number;
  readonly live: number;
}

interface Job {
  id: number;
  lang: string;
  text: string;
  resolve(x: Extraction): void;
  reject(e: Error): void;
}

interface Slot {
  worker: Worker;
  job?: Job;
  timer?: ReturnType<typeof setTimeout>;
}

export function defaultWorkers(): number {
  return Math.max(1, Math.min(4, availableParallelism() - 1));
}

function inProcess(): ParsePool {
  return { parse: extract, close: () => {}, workers: 0, live: 0 };
}

export function createParsePool(opts: { workers?: number; timeoutMs?: number; idleMs?: number } = {}): ParsePool {
  const n = opts.workers ?? defaultWorkers();
  if (n <= 0 || typeof Worker === "undefined") return inProcess();
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const idleMs = opts.idleMs ?? 5_000;
  const url = workerUrl("src/index/parse-worker.ts", new URL("./parse-worker.ts", import.meta.url));
  const slots = new Set<Slot>();
  const queue: Job[] = [];
  let idle: ReturnType<typeof setTimeout> | undefined;
  let nextId = 0;
  let closed = false;

  const release = (slot: Slot): Job | undefined => {
    const job = slot.job;
    clearTimeout(slot.timer);
    slot.job = undefined;
    return job;
  };

  const fail = (slot: Slot, why: string): void => {
    if (!slots.delete(slot)) return;
    const job = release(slot);
    slot.worker.terminate();
    job?.reject(new Error(why));
    pump();
  };

  const spawn = (): Slot => {
    const slot: Slot = { worker: new Worker(url) };
    slot.worker.onmessage = (ev: MessageEvent<{ id: number; result?: Extraction; error?: string }>) => {
      if (slot.job?.id !== ev.data.id) return;
      const job = release(slot)!;
      if (ev.data.result) job.resolve(ev.data.result);
      else job.reject(new Error(ev.data.error ?? "parse failed"));
      pump();
    };
    slot.worker.onerror = (ev) => {
      ev.preventDefault?.();
      fail(slot, `parse worker crashed: ${ev.message}`);
    };
    slots.add(slot);
    return slot;
  };

  const freeSlot = (): Slot | undefined => {
    for (const slot of slots) if (!slot.job) return slot;
    return slots.size < n ? spawn() : undefined;
  };

  const closeIdle = (): void => {
    for (const slot of slots) slot.worker.terminate();
    slots.clear();
  };

  const pump = (): void => {
    clearTimeout(idle);
    while (queue.length > 0) {
      const slot = freeSlot();
      if (!slot) return;
      const job = queue.shift()!;
      slot.job = job;
      slot.timer = setTimeout(() => fail(slot, `parse timed out after ${timeoutMs} ms`), timeoutMs);
      slot.worker.postMessage({ id: job.id, lang: job.lang, text: job.text });
    }
    if (slots.size === 0 || [...slots].some((slot) => slot.job)) return;
    idle = setTimeout(closeIdle, idleMs);
    idle.unref?.();
  };

  return {
    workers: n,
    get live() {
      return slots.size;
    },
    parse(lang, text) {
      if (closed) return Promise.reject(new Error("parse pool closed"));
      return new Promise<Extraction>((resolve, reject) => {
        queue.push({ id: nextId++, lang, text, resolve, reject });
        pump();
      });
    },
    close() {
      closed = true;
      for (const job of queue.splice(0)) job.reject(new Error("parse pool closed"));
      for (const slot of [...slots]) fail(slot, "parse pool closed");
    },
  };
}

let shared: { pool: ParsePool; users: number } | undefined;

/** One pool for every project in the process. Closing ends only the caller's use of it; the last one out stops the workers. */
export function sharedParsePool(): ParsePool {
  const lease = (shared ??= { pool: createParsePool(), users: 0 });
  lease.users++;
  let closed = false;
  return {
    workers: lease.pool.workers,
    get live() {
      return lease.pool.live;
    },
    parse: (lang, text) => (closed ? Promise.reject(new Error("parse pool closed")) : lease.pool.parse(lang, text)),
    close() {
      if (closed) return;
      closed = true;
      if (--lease.users > 0) return;
      shared = undefined;
      lease.pool.close();
    },
  };
}
