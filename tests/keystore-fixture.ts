import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";

export function scratch(dirs: string[], stubs: string[], prefix: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(base);
  const root = join(base, "proj");
  const bin = join(base, "bin");
  const stateDir = join(base, "state");
  const keyDir = join(base, "keys");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(keyDir, { recursive: true });
  const suf = process.platform === "win32" ? ".exe" : "";
  for (const name of stubs) {
    writeFileSync(join(bin, name + suf), "stub");
  }
  writeFileSync(join(keyDir, "agent.key"), "private");
  writeFileSync(join(root, "names.txt"), "a\n");
  return { root, bin, stateDir, keyDir };
}

export function withPath<T>(bin: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

export function withKeyDir<T>(keyDir: string, fn: () => T): T {
  const saved = process.env.KOICHI_KEY_DIR;
  process.env.KOICHI_KEY_DIR = keyDir;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.KOICHI_KEY_DIR;
    else process.env.KOICHI_KEY_DIR = saved;
  }
}

export function optsOf(root: string, stateDir: string, db: ReturnType<typeof openLog>, extra?: Record<string, unknown>) {
  const registry = createRegistry([runCmdTool]);
  return { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry, ...extra };
}
