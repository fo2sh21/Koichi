import { type FSWatcher, watch } from "node:fs";
import type { SqlDb } from "../core/sqlite.ts";
import { relOf } from "./eligible.ts";
import { changedSince, reindexPaths, type RefreshStats } from "./fresh.ts";
import { indexRepo, type IndexStats } from "./indexer.ts";
import { canonical } from "./listing.ts";
import { createParsePool, type ParsePool, sharedParsePool } from "./pool.ts";
import { openIndex } from "./schema.ts";

export interface ServiceOpts {
  stateDir: string;
  workers?: number;
  burst?: number;
  burstWindowMs?: number;
}

const GIT_STATE = /^\.git\/(HEAD|index)$/i;

export class IndexService {
  readonly root: string;
  readonly db: SqlDb;
  readonly path: string;
  private readonly opts: ServiceOpts;
  private readonly pool: ParsePool;
  private chain: Promise<unknown> = Promise.resolve();
  private needFull = true;
  private readonly queued = new Set<string>();
  private watcher: FSWatcher | null = null;
  private windowStart = 0;
  private windowCount = 0;
  private closed = false;
  lastFull: IndexStats | null = null;

  private constructor(root: string, db: SqlDb, path: string, opts: ServiceOpts) {
    this.root = root;
    this.db = db;
    this.path = path;
    this.opts = opts;
    this.pool = opts.workers === undefined ? sharedParsePool() : createParsePool({ workers: opts.workers });
  }

  static open(root: string, opts: ServiceOpts): IndexService {
    const canon = canonical(root);
    const { db, path } = openIndex(opts.stateDir, canon);
    return new IndexService(canon, db, path, opts);
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  get stateDir(): string {
    return this.opts.stateDir;
  }

  get dirty(): boolean {
    return this.needFull || this.queued.size > 0;
  }

  refresh(): Promise<IndexStats | RefreshStats | null> {
    return this.serial(async () => {
      if (this.closed) return null;
      if (this.needFull) {
        this.needFull = false;
        this.queued.clear();
        this.lastFull = await indexRepo(this.db, this.root, { stateDir: this.opts.stateDir, pool: this.pool });
        return this.lastFull;
      }
      if (this.queued.size === 0) return null;
      const rels = [...this.queued];
      this.queued.clear();
      return reindexPaths(this.db, this.root, rels, { stateDir: this.opts.stateDir });
    });
  }

  onWrite(absPaths: readonly string[]): Promise<RefreshStats | null> {
    const rels = absPaths.map((p) => relOf(this.root, p)).filter((r): r is string => r !== null);
    if (rels.length === 0) return Promise.resolve(null);
    return this.serial(() => reindexPaths(this.db, this.root, rels, { stateDir: this.opts.stateDir }));
  }

  verify(rels: readonly string[]): Promise<string[]> {
    return this.serial(async () => {
      const stale = changedSince(this.db, this.root, rels);
      if (stale.length > 0) await reindexPaths(this.db, this.root, stale, { stateDir: this.opts.stateDir });
      return stale;
    });
  }

  hint(filename: string | null): void {
    const now = Date.now();
    if (now - this.windowStart > (this.opts.burstWindowMs ?? 1000)) {
      this.windowStart = now;
      this.windowCount = 0;
    }
    this.windowCount++;
    if (filename === null || this.windowCount > (this.opts.burst ?? 200)) {
      this.needFull = true;
      return;
    }
    const rel = filename.replaceAll("\\", "/");
    if (GIT_STATE.test(rel)) this.needFull = true;
    else if (!/^\.git(\/|$)/i.test(rel)) this.queued.add(rel);
  }

  startWatcher(): boolean {
    if (this.watcher || this.closed) return this.watcher !== null;
    try {
      this.watcher = watch(this.root, { recursive: true, persistent: false }, (_event, filename) => this.hint(filename ?? null));
      this.watcher.on("error", () => {
        this.needFull = true;
        this.watcher?.close();
        this.watcher = null;
      });
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.watcher?.close();
    this.watcher = null;
    await this.chain;
    this.pool.close();
    this.db.close();
  }
}
