import { Worker } from "node:worker_threads";

export interface FileStat {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  nlink: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

const FIELDS = 6;
const MIN_BATCH = 64;
const START_TIMEOUT_MS = 3000;

const CODE = `const { parentPort } = require("node:worker_threads");
const { promises } = require("node:fs");
parentPort.on("message", async (m) => {
  const out = new Float64Array(m.out);
  await Promise.all(m.paths.map(async (p, i) => {
    const o = i * ${FIELDS};
    try {
      const st = await promises.lstat(p);
      out[o] = st.isSymbolicLink() ? 3 : st.isFile() ? 1 : st.isDirectory() ? 2 : 4;
      out[o + 1] = st.size;
      out[o + 2] = st.mtimeMs;
      out[o + 3] = st.ctimeMs;
      out[o + 4] = st.ino;
      out[o + 5] = st.nlink;
    } catch {
      out[o] = 0;
    }
  }));
  const done = new Int32Array(m.done);
  Atomics.store(done, 0, 1);
  Atomics.notify(done, 0);
});`;

class Row implements FileStat {
  private readonly kind: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly ino: number;
  readonly nlink: number;
  constructor(kind: number, size: number, mtimeMs: number, ctimeMs: number, ino: number, nlink: number) {
    this.kind = kind;
    this.size = size;
    this.mtimeMs = mtimeMs;
    this.ctimeMs = ctimeMs;
    this.ino = ino;
    this.nlink = nlink;
  }
  isFile(): boolean {
    return this.kind === 1;
  }
  isDirectory(): boolean {
    return this.kind === 2;
  }
  isSymbolicLink(): boolean {
    return this.kind === 3;
  }
}

let worker: Worker | null | undefined;

function send(w: Worker, paths: readonly string[], timeoutMs: number): Float64Array | null {
  const out = new SharedArrayBuffer(Math.max(1, paths.length) * FIELDS * 8);
  const done = new SharedArrayBuffer(4);
  w.postMessage({ paths, out, done });
  if (Atomics.wait(new Int32Array(done), 0, 0, timeoutMs) === "timed-out") return null;
  return new Float64Array(out);
}

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    const w = new Worker(CODE, { eval: true });
    w.unref();
    w.on("error", () => drop());
    worker = send(w, [], START_TIMEOUT_MS) === null ? null : w;
    if (worker === null) void w.terminate();
  } catch {
    worker = null;
  }
  return worker;
}

function drop(): void {
  const w = worker;
  worker = null;
  if (w) void w.terminate();
}

export function lstatMany(paths: readonly string[]): Array<FileStat | null> | null {
  if (paths.length < MIN_BATCH) return null;
  const w = getWorker();
  if (w === null) return null;
  const out = send(w, paths, START_TIMEOUT_MS + paths.length);
  if (out === null) {
    drop();
    return null;
  }
  const rows: Array<FileStat | null> = new Array(paths.length);
  for (let i = 0; i < paths.length; i++) {
    const o = i * FIELDS;
    rows[i] = out[o] === 0 ? null : new Row(out[o]!, out[o + 1]!, out[o + 2]!, out[o + 3]!, out[o + 4]!, out[o + 5]!);
  }
  return rows;
}
