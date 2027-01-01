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
  jobs: Job[];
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
  let idle: ReturnType<typeof setTimeout> | undefined;
  let nextId = 0;
  let closed = false;

  const drop = (slot: Slot): Job[] => {
    slots.delete(slot);
    clearTimeout(slot.timer);
    slot.worker.terminate();
    return slot.jobs.splice(0);
  };

  const armIdle = (): void => {
    clearTimeout(idle);
    if (slots.size === 0 || [...slots].some((slot) => slot.jobs.length > 0)) return;
    idle = setTimeout(() => [...slots].forEach(drop), idleMs);
    idle.unref?.();
  };

  const timeOut = (slot: Slot): void => {
    const [running, ...waiting] = drop(slot);
    running?.reject(new Error(`parse timed out after ${timeoutMs} ms`));
    waiting.forEach(send);
    armIdle();
  };

  const watch = (slot: Slot): void => {
    clearTimeout(slot.timer);
    if (slot.jobs.length > 0) slot.timer = setTimeout(() => timeOut(slot), timeoutMs);
  };

  const spawn = (): Slot => {
    const slot: Slot = { worker: new Worker(url), jobs: [] };
    slot.worker.onmessage = (ev: MessageEvent<{ id: number; result?: Extraction; error?: string }>) => {
      const at = slot.jobs.findIndex((j) => j.id === ev.data.id);
      if (at < 0) return;
      const [job] = slot.jobs.splice(at, 1) as [Job];
      watch(slot);
      if (ev.data.result) job.resolve(ev.data.result);
      else job.reject(new Error(ev.data.error ?? "parse failed"));
      armIdle();
    };
    slot.worker.onerror = (ev) => {
      ev.preventDefault?.();
      for (const job of drop(slot)) job.reject(new Error(`parse worker crashed: ${ev.message}`));
      armIdle();
    };
    slots.add(slot);
    return slot;
  };

  const leastBusy = (): Slot => {
    const best = [...slots].sort((a, b) => a.jobs.length - b.jobs.length)[0];
    return best && (best.jobs.length === 0 || slots.size >= n) ? best : spawn();
  };

  /** Posts at once: the indexer reads a whole batch without yielding, so a parse held back here would leave its worker idle. */
  const send = (job: Job): void => {
    const slot = leastBusy();
    slot.jobs.push(job);
    if (slot.jobs.length === 1) watch(slot);
    slot.worker.postMessage({ id: job.id, lang: job.lang, text: job.text });
  };

  return {
    workers: n,
    get live() {
      return slots.size;
    },
    parse(lang, text) {
      if (closed) return Promise.reject(new Error("parse pool closed"));
      return new Promise<Extraction>((resolve, reject) => {
        clearTimeout(idle);
        send({ id: nextId++, lang, text, resolve, reject });
      });
    },
    close() {
      closed = true;
      clearTimeout(idle);
      for (const slot of [...slots]) for (const job of drop(slot)) job.reject(new Error("parse pool closed"));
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
