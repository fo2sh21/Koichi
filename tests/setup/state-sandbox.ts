import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STATE_DIR_ENV } from "../../src/core/app-name.ts";

process.env.KOICHI_KEY_DIR = mkdtempSync(join(tmpdir(), "lma-keys-"));
process.env.KOICHI_SCRATCH_BASE = mkdtempSync(join(tmpdir(), "lma-scratch-"));

const active: Array<{ prev: string | undefined; prevFetch: string | undefined; dir: string }> = [];

beforeEach(() => {
  const prev = process.env[STATE_DIR_ENV];
  const prevFetch = process.env.HARNESS_DISABLE_PRICE_FETCH;
  const dir = mkdtempSync(join(tmpdir(), "lma-state-"));
  active.push({ prev, prevFetch, dir });
  process.env[STATE_DIR_ENV] = dir;
  process.env.HARNESS_DISABLE_PRICE_FETCH = "1";
});

afterEach(() => {
  const entry = active.pop();
  if (!entry) return;
  if (entry.prev === undefined) {
    delete process.env[STATE_DIR_ENV];
  } else {
    process.env[STATE_DIR_ENV] = entry.prev;
  }
  if (entry.prevFetch === undefined) {
    delete process.env.HARNESS_DISABLE_PRICE_FETCH;
  } else {
    process.env.HARNESS_DISABLE_PRICE_FETCH = entry.prevFetch;
  }
  try {
    rmSync(entry.dir, { recursive: true, force: true });
  } catch {}
});
