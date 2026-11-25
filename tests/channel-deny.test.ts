import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { resolveDaemonEndpoint } from "../src/daemon/endpoint.ts";
import { check } from "../src/gateway/chain.ts";
import { recordAlwaysAllowGrant } from "../src/gateway/grants.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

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

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-chdeny-")));
  dirs.push(base);
  const root = join(base, "proj");
  const bin = join(base, "bin");
  const stateDir = join(base, "state");
  const otherStateDir = join(base, "other-state");
  const keyDir = join(base, "keys");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(otherStateDir, { recursive: true });
  mkdirSync(keyDir, { recursive: true });
  const suf = process.platform === "win32" ? ".exe" : "";
  for (const name of ["mycat", "git", "bun", "node", "koichi", "security", "secret-tool"]) {
    writeFileSync(join(bin, name + suf), "stub");
  }
  writeFileSync(join(keyDir, "agent.key"), "private");
  writeFileSync(join(root, "names.txt"), "a\n");
  return { root, bin, stateDir, otherStateDir, keyDir };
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

function optsOf(root: string, stateDir: string, db: ReturnType<typeof openLog>, extra?: Record<string, unknown>) {
  const registry = createRegistry([runCmdTool, readFileTool, writeFileTool]);
  return { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry, ...extra };
}

describe("channel denies: the local private-key file", () => {
  test("the key dir is refused in build and auto tiers, even with an allow-all grant", () => {
    const { root, bin, stateDir, keyDir } = scratch();
    const keyFile = join(keyDir, "agent.key");
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const base = optsOf(root, stateDir, db, { outsideRootPolicy: { allowedRoots: [keyDir] } });
      const registry = base.registry;
      withKeyDir(keyDir, () => {
        const keyRead = check("read_file", { path: keyFile }, base);
        expect(keyRead.verdict).toBe("deny");
        expect(keyRead.reason).toContain("secret");
        withPath(bin, () => {
          expect(check("run_cmd", { command: `mycat ${keyFile}` }, base).verdict).toBe("deny");
        });
        expect(check("write_file", { path: keyFile, content: "x" }, base).verdict).toBe("deny");
        const auto = optsOf(root, stateDir, db, { autoTier: true });
        expect(check("read_file", { path: keyFile }, auto).verdict).toBe("deny");
        recordAlwaysAllowGrant(db, "r", registry.version);
        const allowed = optsOf(root, stateDir, db, { outsideRootPolicy: { allowedRoots: [keyDir] } });
        expect(check("read_file", { path: keyFile }, allowed).verdict).toBe("deny");
        withPath(bin, () => {
          expect(check("run_cmd", { command: `mycat ${keyFile}` }, allowed).verdict).toBe("deny");
        });
      });
    } finally {
      db.close();
    }
  });
});

describe("channel denies: the live daemon endpoint", () => {
  test("naming the daemon pipe or socket in run_cmd is denied", () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const opts = optsOf(root, stateDir, db);
      const endpoint = resolveDaemonEndpoint(stateDir);
      expect(endpoint.length).toBeGreaterThan(0);
      const v = check("run_cmd", { command: `mycat ${endpoint}` }, opts);
      expect(v.verdict).toBe("deny");
    } finally {
      db.close();
    }
  });
});

describe("channel denies: the live harness CLI", () => {
  test("koichi and bun cli.ts against the live daemon are denied; a different --state-dir is allowed", () => {
    const { root, bin, stateDir, otherStateDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const opts = optsOf(root, stateDir, db);
      const harnessRoot = join(import.meta.dir, "..");
      const cli = join(harnessRoot, "src", "runtime", "cli.ts");
      withPath(bin, () => {
        const bare = check("run_cmd", { command: "koichi sessions list" }, opts);
        expect(bare.verdict).toBe("deny");
        expect(bare.reason).toContain("--state-dir");
        const viaBun = check("run_cmd", { command: `bun ${cli} serve` }, opts);
        expect(viaBun.verdict).toBe("deny");
        expect(viaBun.reason).toContain("--state-dir");
        const sameDir = check("run_cmd", { command: `koichi --state-dir ${stateDir} sessions list` }, opts);
        expect(sameDir.verdict).toBe("deny");
        const other = check("run_cmd", { command: `koichi --state-dir ${otherStateDir} sessions list` }, opts);
        expect(other.verdict).toBe("allow");
        const otherEq = check("run_cmd", { command: `bun ${cli} --state-dir=${otherStateDir} sessions list` }, opts);
        expect(otherEq.verdict).toBe("allow");
      });
    } finally {
      db.close();
    }
  });

  test("a pipe chain that drives the live CLI in a later stage is denied", () => {
    const { root, bin, stateDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const opts = optsOf(root, stateDir, db);
      withPath(bin, () => {
        const v = check("run_cmd", { command: "git status | koichi sessions list" }, opts);
        expect(v.verdict).toBe("deny");
      });
    } finally {
      db.close();
    }
  });
});

describe("channel denies: the OS keystore", () => {
  test("credential-manager reads are denied while nearby commands stay allowed", () => {
    const { root, bin, stateDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    try {
      const opts = optsOf(root, stateDir, db);
      withPath(bin, () => {
        for (const cmd of [
          "cmdkey /list",
          "powershell -c Get-StoredCredential",
          "security find-generic-password -s example",
          "secret-tool lookup service account",
        ]) {
          const v = check("run_cmd", { command: cmd }, opts);
          expect([cmd, v.verdict]).toEqual([cmd, "deny"]);
          if (v.verdict === "deny") expect(v.reason).toContain("keystore");
        }
        expect(check("run_cmd", { command: "git status" }, opts).verdict).toBe("allow");
        expect(check("run_cmd", { command: "bun test" }, opts).verdict).toBe("allow");
        expect(check("run_cmd", { command: "node scripts/app.js" }, opts).verdict).toBe("allow");
        expect(check("run_cmd", { command: "security list-keychains" }, opts).verdict).toBe("allow");
        expect(check("run_cmd", { command: "secret-tool --help" }, opts).verdict).toBe("allow");
        const echo = check("run_cmd", { command: "echo cli.ts" }, opts);
        expect(echo.verdict).toBe("deny");
        if (echo.verdict === "deny") expect(echo.reason).toContain("shell builtin");
      });
    } finally {
      db.close();
    }
  });
});
