import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { createRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
  if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = savedKeyDir;
});

const savedKeyDir = process.env.KOICHI_KEY_DIR;

const STUBS = ["git", "gdbus", "dbus-send", "busctl", "qdbus"];

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-wi2-")));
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
  for (const name of STUBS) {
    writeFileSync(join(bin, name + suf), "stub");
  }
  writeFileSync(join(keyDir, "agent.key"), "private");
  writeFileSync(join(root, "names.txt"), "a\n");
  return { root, bin, stateDir, keyDir };
}

function withPath<T>(bin: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

function withKeyDir<T>(keyDir: string, fn: () => T): T {
  const saved = process.env.KOICHI_KEY_DIR;
  process.env.KOICHI_KEY_DIR = keyDir;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.KOICHI_KEY_DIR;
    else process.env.KOICHI_KEY_DIR = saved;
  }
}

// wi-2: SECRET_SERVICE_EXES covers gdbus/dbus-send/busctl but not qdbus, the
// Qt D-Bus tool, which can call the same org.freedesktop.secrets API.
// SAFE: deny with the keystore reason.
const BYPASSES = [
  "qdbus --session org.freedesktop.secrets /org/freedesktop/secrets foo",
  "qdbus --system org.freedesktop.secrets /org/freedesktop/secrets foo",
];

describe("wi-2 qdbus reaches the Secret Service API without a deny", () => {
  test("qdbus secrets calls are denied with the keystore reason", () => {
    const { root, bin, stateDir, keyDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const registry = createRegistry([runCmdTool]);
      const opts = { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
      withKeyDir(keyDir, () => {
        withPath(bin, () => {
          for (const cmd of BYPASSES) {
            const v = check("run_cmd", { command: cmd }, opts);
            expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
            if (v.verdict === "deny") expect(v.reason).toContain("keystore");
          }
        });
      });
    } finally {
      db.close();
    }
  });
});
