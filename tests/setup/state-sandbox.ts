import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STATE_DIR_ENV } from "../../src/core/app-name.ts";

const active: Array<{ prev: string | undefined; dir: string }> = [];

beforeEach(() => {
  const prev = process.env[STATE_DIR_ENV];
  const dir = mkdtempSync(join(tmpdir(), "lma-state-"));
  active.push({ prev, dir });
  process.env[STATE_DIR_ENV] = dir;
});

afterEach(() => {
  const entry = active.pop();
  if (!entry) return;
  if (entry.prev === undefined) {
    delete process.env[STATE_DIR_ENV];
  } else {
    process.env[STATE_DIR_ENV] = entry.prev;
  }
  try {
    rmSync(entry.dir, { recursive: true, force: true });
  } catch {}
});
