import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { z } from "zod";
import { writeTmpThenRename } from "../core/state-dir.ts";
import { withStateLock } from "../outside/approvals-lock.ts";

export const SKILL_STORES_LOCK_FILE = "skills.lock";

// Runs fn while holding the state folder's lock.
export type StoreLock = <T>(fn: () => T) => T;

export function skillStoreLock(stateDir: string): StoreLock {
  return <T>(fn: () => T): T =>
    withStateLock(
      stateDir,
      SKILL_STORES_LOCK_FILE,
      "skill data is locked by another Koichi process; try again in a moment",
      fn,
    );
}

export interface StoreFile<T> {
  readonly path: string;
  read(): T;
  update(lock: StoreLock, change: (current: T) => T): T;
}

// A JSON file in the state folder: strict schema, read fresh every time, and
// every change is read, changed, checked and replaced inside the lock.
export function storeFile<T>(
  stateDir: string,
  file: string,
  schema: z.ZodType<T>,
  empty: () => T,
): StoreFile<T> {
  const path = join(stateDir, file);

  function read(): T {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty();
      throw new Error(`Koichi cannot read its saved data: ${path} is damaged. Fix or remove the file.`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error(`Koichi cannot read its saved data: ${path} is damaged. Fix or remove the file.`);
    }
    const checked = schema.safeParse(raw);
    if (!checked.success) {
      throw new Error(`Koichi cannot read its saved data: ${path} is damaged. Fix or remove the file.`);
    }
    return checked.data;
  }

  function update(lock: StoreLock, change: (current: T) => T): T {
    return lock(() => {
      const current = read();
      const next = change(current);
      if (next === current) return current;
      const checked = schema.safeParse(next);
      if (!checked.success) {
        throw new Error(`Koichi did not save ${path}: the new data is not valid.`);
      }
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
      const data = Buffer.from(`${JSON.stringify(checked.data, null, 2)}\n`, "utf8");
      writeTmpThenRename(tmp, path, data, 0o600);
      return checked.data;
    });
  }

  return { path, read, update };
}

// Keep at most `cap` items, dropping the oldest by time first. When times are
// equal the tie-breaker decides, so the result is always the same.
export function capByTime<T>(
  items: T[],
  cap: number,
  at: (item: T) => string,
  tie: (item: T) => string,
): T[] {
  if (items.length <= cap) return items;
  return [...items]
    .sort((x, y) => {
      const tx = Date.parse(at(x));
      const ty = Date.parse(at(y));
      const nx = Number.isNaN(tx) ? 0 : tx;
      const ny = Number.isNaN(ty) ? 0 : ty;
      if (nx !== ny) return nx - ny;
      const sx = tie(x);
      const sy = tie(y);
      return sx < sy ? -1 : sx > sy ? 1 : 0;
    })
    .slice(-cap);
}
