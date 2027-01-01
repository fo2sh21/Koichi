import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, finishRun, openLog, setRunStatus, startRun } from "../../src/core/event-log.ts";
import type { SqlDb } from "../../src/core/sqlite.ts";
import { isEnvDoctorCommand, runDoctorOnDb } from "../../src/runtime/doctor/cmd.ts";
import { runDaemonChecks } from "../../src/runtime/doctor/env/daemon.ts";
import { envExitCode, formatEnvJson, formatEnvText, runEnvChecks } from "../../src/runtime/doctor/env/runner.ts";
import { runSetupChecks } from "../../src/runtime/doctor/env/setup.ts";
import { runTerminalChecks } from "../../src/runtime/doctor/env/terminal.ts";
import type { EnvCheck, EnvContext, SpawnResult } from "../../src/runtime/doctor/env/types.ts";

function okSpawn(): SpawnResult {
  return { status: 0, stdout: "opentui-ok\n", stderr: "", timedOut: false, error: null };
}

function baseCtx(overrides: Partial<EnvContext> = {}): EnvContext {
  return {
    env: { TERM: "xterm-256color", TERM_PROGRAM: "WezTerm", COLORTERM: "truecolor" },
    platform: "linux",
    isTTY: true,
    osRelease: "",
    versions: { bun: "1.4.4", node: "v24.1.0" },
    engines: { bun: ">=1.4.4", node: ">=24" },
    stateDir: "/tmp/lma-doctor-env-test/state",
    stateDirExists: true,
    stateDirMode: 0o700,
    stateDirWritable: true,
    stateDirError: null,
    config: { found: true, path: "/tmp/lma-doctor-env-test/config.json", parseError: null, providers: ["opencode-go"], defaultSpec: "opencode-go" },
    keyPresent: () => true,
    keyEnvName: () => "OPENCODE_GO_API_KEY",
    defaultModel: () => "deepseek-v4.1-flash",
    lock: { present: false, path: "/tmp/lma-doctor-env-test/state/locks/daemon.lock", endpoint: null, pid: null, alive: false, corrupt: false },
    ping: { attempted: false, ok: false, latencyMs: null, error: null },
    daemonLog: { path: "/tmp/lma-doctor-env-test/state/logs/daemon.log", recentErrors: 0, lastError: null },
    clients: { storeError: null, storePath: "/tmp/lma-doctor-env-test/state/clients.json", store: [], pairedLive: [], pairedIds: new Set(), logError: null, logUnavailable: false },
    openTui: { cmd: "bun", args: ["-e", "probe"], cwd: "/tmp/lma-doctor-env-test" },
    spawn: () => okSpawn(),
    now: () => 1000,
    probeUnicode: () => Promise.resolve("wide"),
    ...overrides,
  };
}

function levels(checks: EnvCheck[]): Record<string, number> {
  const out: Record<string, number> = { ok: 0, warn: 0, error: 0 };
  for (const c of checks) out[c.level] = (out[c.level] ?? 0) + 1;
  return out;
}

describe("doctor env terminal", () => {
  test("ok on a known terminal", async () => {
    const checks = await runTerminalChecks(baseCtx(), false);
    expect(checks.length).toBe(7);
    expect(levels(checks)).toEqual({ ok: 7, warn: 0, error: 0 });
  });

  test("warn on unknown terminal and low colour on a TTY", async () => {
    const checks = await runTerminalChecks(
      baseCtx({ env: { TERM: "xterm", COLORTERM: "" }, isTTY: true }),
      false,
    );
    const codes = checks.filter((c) => c.level === "warn").map((c) => c.code);
    expect(codes).toContain("terminal-unknown");
    expect(codes).toContain("color-depth-low");
    expect(codes).toContain("sync-unknown");
    for (const c of checks.filter((x) => x.level === "warn")) expect(c.fix).toBeDefined();
  });

  test("unknown terminal is ok when piped", async () => {
    const checks = await runTerminalChecks(baseCtx({ env: { TERM: "xterm" }, isTTY: false }), false);
    expect(checks.every((c) => c.level === "ok")).toBe(true);
  });

  test("missing TERM warns off Windows and is ok on Windows", async () => {
    const posix = await runTerminalChecks(baseCtx({ env: {}, platform: "linux" }), false);
    const w = posix.find((c) => c.code === "term-missing");
    expect(w?.level).toBe("warn");
    expect(w?.fix).toBeDefined();
    const win = await runTerminalChecks(baseCtx({ env: {}, platform: "win32" }), false);
    expect(win.find((c) => c.code === "term-missing")).toBeUndefined();
    expect(envExitCode(win)).toBe(0);
  });

  test("probe wide is ok, timeout warns, never hangs", async () => {
    const wide = await runTerminalChecks(baseCtx(), true);
    expect(wide.find((c) => c.code === "unicode-probe")?.level).toBe("ok");
    const slow = await runTerminalChecks(baseCtx({ probeUnicode: () => Promise.resolve("timeout") }), true);
    const t = slow.find((c) => c.code === "unicode-timeout");
    expect(t?.level).toBe("warn");
    expect(t?.fix).toBeDefined();
  });

  test("windows reports the os build", async () => {
    const checks = await runTerminalChecks(baseCtx({ platform: "win32", osRelease: "10.0.22631" }), false);
    expect(checks.find((c) => c.code === "conpty")?.message).toContain("10.0.22631");
  });
});

describe("doctor env daemon", () => {
  test("ok when absent and store consistent", () => {
    const checks = runDaemonChecks(baseCtx());
    expect(checks.map((c) => c.code)).toEqual(["daemon-absent", "clients-consistent"]);
    expect(levels(checks).error).toBe(0);
  });

  test("ok with one paired client", () => {
    const rec = { clientId: "abc", name: "local", publicKey: "pub" };
    const checks = runDaemonChecks(baseCtx({ clients: { ...baseCtx().clients, store: [rec], pairedLive: [rec], pairedIds: new Set(["abc"]) } }));
    expect(checks.find((c) => c.code === "clients-consistent")?.level).toBe("ok");
  });

  test("stale lock warns with the lock path", () => {
    const checks = runDaemonChecks(
      baseCtx({ lock: { present: true, path: "/s/locks/daemon.lock", endpoint: "x", pid: 1234, alive: false, corrupt: false } }),
    );
    const w = checks.find((c) => c.code === "daemon-stale-lock");
    expect(w?.level).toBe("warn");
    expect(w?.fix).toContain("/s/locks/daemon.lock");
  });

  test("failed ping is an error", () => {
    const checks = runDaemonChecks(
      baseCtx({
        lock: { present: true, path: "/s/locks/daemon.lock", endpoint: "ep", pid: 9, alive: true, corrupt: false },
        ping: { attempted: true, ok: false, latencyMs: null, error: "refused" },
      }),
    );
    const e = checks.find((c) => c.code === "daemon-ping-failed");
    expect(e?.level).toBe("error");
    expect(e?.fix).toContain("logs/daemon.log");
    expect(envExitCode(checks)).toBe(1);
  });

  test("logged daemon errors warn with the last one and the log path", () => {
    const lastError = { t: "2026-01-02T03:04:05.000Z", pid: 9, level: "error" as const, msg: "daemon crashed: boom\n    at body.ts" };
    const checks = runDaemonChecks(baseCtx({ daemonLog: { path: "/s/logs/daemon.log", recentErrors: 2, lastError } }));
    const w = checks.find((c) => c.code === "daemon-log-errors");
    expect(w?.level).toBe("warn");
    expect(w?.message).toBe("2 errors logged in the last 24 hours, last at 2026-01-02T03:04:05.000Z: daemon crashed: boom");
    expect(w?.fix).toBe("read /s/logs/daemon.log");
    expect(envExitCode(checks)).toBe(0);
  });

  test("stored client without pairing is an error; log-only client warns", () => {
    const ghosts = runDaemonChecks(
      baseCtx({ clients: { ...baseCtx().clients, store: [{ clientId: "g", name: "ghost", publicKey: "k" }] } }),
    );
    expect(ghosts.find((c) => c.code === "clients-store-mismatch")?.level).toBe("error");
    const missing = runDaemonChecks(
      baseCtx({ clients: { ...baseCtx().clients, pairedIds: new Set(["zz"]) } }),
    );
    expect(missing.find((c) => c.code === "clients-missing-from-store")?.level).toBe("warn");
  });
});

describe("doctor env setup", () => {
  test("ok on a healthy machine", () => {
    const checks = runSetupChecks(baseCtx());
    expect(checks.every((c) => c.level === "ok")).toBe(true);
  });

  test("warn when config missing, dir world-writable, node missing", () => {
    const checks = runSetupChecks(
      baseCtx({
        config: { found: false, path: "/nowhere/config.json", parseError: null, providers: [], defaultSpec: null },
        stateDirMode: 0o777,
        versions: { bun: "1.4.4", node: null },
      }),
    );
    expect(checks.find((c) => c.code === "config-missing")?.level).toBe("warn");
    expect(checks.find((c) => c.code === "state-dir-world-writable")?.level).toBe("warn");
    expect(checks.find((c) => c.code === "node-missing")?.level).toBe("warn");
    expect(envExitCode(checks)).toBe(0);
  });

  test("error when dir missing, config broken, provider unknown, key missing, opentui dead, bun old", () => {
    const missing = runSetupChecks(baseCtx({ stateDirExists: false, stateDirWritable: false, stateDirError: "nope" }));
    expect(missing.find((c) => c.code === "state-dir-missing")?.level).toBe("error");
    const broken = runSetupChecks(
      baseCtx({ config: { found: true, path: "/c.json", parseError: "invalid JSON", providers: [], defaultSpec: null } }),
    );
    expect(broken.find((c) => c.code === "config-parse-error")?.level).toBe("error");
    const unknown = runSetupChecks(
      baseCtx({ config: { found: true, path: "/c.json", parseError: null, providers: ["mine"], defaultSpec: "nope/m" } }),
    );
    expect(unknown.find((c) => c.code === "default-provider-unknown")?.level).toBe("error");
    const nokey = runSetupChecks(baseCtx({ keyPresent: () => false }));
    expect(nokey.find((c) => c.code === "default-provider-no-key")?.level).toBe("error");
    const tui = runSetupChecks(
      baseCtx({ spawn: () => ({ status: 1, stdout: "", stderr: "boom", timedOut: false, error: null }) }),
    );
    expect(tui.find((c) => c.code === "opentui-load-failed")?.level).toBe("error");
    const old = runSetupChecks(baseCtx({ versions: { bun: "1.0.0", node: "v24.1.0" } }));
    expect(old.find((c) => c.code === "bun-version-mismatch")?.level).toBe("error");
    expect(envExitCode(old)).toBe(1);
  });

  test("old node warns only", () => {
    const checks = runSetupChecks(baseCtx({ versions: { bun: "1.4.4", node: "v20.0.0" } }));
    expect(checks.find((c) => c.code === "node-version-mismatch")?.level).toBe("warn");
    expect(envExitCode(checks)).toBe(0);
  });
});

describe("doctor env output", () => {
  test("text lines carry level and fix hints", async () => {
    const checks = await runEnvChecks(baseCtx({ env: {} }), { probe: false });
    const text = formatEnvText(checks);
    expect(text.startsWith("doctor env")).toBe(true);
    for (const c of checks) {
      expect(text).toContain(`[${c.level}] ${c.group}:`);
      if (c.level !== "ok") expect(text).toContain("(fix:");
    }
  });

  test("json shape has stable keys", async () => {
    const checks = await runEnvChecks(baseCtx(), { probe: false });
    const out = formatEnvJson(checks) as Record<string, unknown>;
    expect(Object.keys(out)).toEqual(["mode", "checks"]);
    expect(out.mode).toBe("env");
    for (const c of out.checks as { group: string; level: string; code: string; message: string }[]) {
      expect(Object.keys(c).filter((k) => k !== "fix")).toEqual(["group", "level", "code", "message"]);
    }
    expect(envExitCode(checks)).toBe(0);
  });

  test("config values never leak into text or json", async () => {
    const fakeKey = ["sk", "ant", "fake-key-for-doctor-test-0123456789"].join("-");
    const ctx = baseCtx({
      config: { found: true, path: "/tmp/c.json", parseError: null, providers: ["myprov"], defaultSpec: "myprov" },
      keyPresent: () => true,
      defaultModel: () => "m1",
    });
    const checks = await runEnvChecks(ctx, { probe: false });
    void fakeKey;
    const text = formatEnvText(checks);
    const json = JSON.stringify(formatEnvJson(checks));
    expect(text).toContain("myprov");
    expect(text).not.toContain(fakeKey);
    expect(json).not.toContain(fakeKey);
    const scrubbed = formatEnvText([
      { group: "setup", level: "error", code: "x", message: `leak ${fakeKey} here`, fix: undefined },
    ]);
    expect(scrubbed).not.toContain(fakeKey);
  });

  test("env wins as first positional; run target still works", () => {
    expect(isEnvDoctorCommand(["env"])).toBe(true);
    expect(isEnvDoctorCommand(["env", "--json"])).toBe(true);
    expect(isEnvDoctorCommand(["--state-dir", "/tmp/x", "env"])).toBe(true);
    expect(isEnvDoctorCommand(["r1"])).toBe(false);
    expect(isEnvDoctorCommand([])).toBe(false);
  });

  test("existing doctor run analysis still works", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "lma-doctor-env-")));
    const db = openLog(join(dir, "harness.db"));
    startRun(db, "r1");
    appendEvent(db, "r1", "tool.proposed", { nodeId: "n1", tool: "read_file", args: { path: "a.txt" } }, { actor: "model" });
    setRunStatus(db, "r1", "approved", "kernel");
    setRunStatus(db, "r1", "running", "kernel");
    finishRun(db, "r1", "run.completed", { summary: "done\nUnverified: none" }, "succeeded", { actor: "kernel" });
    const out = runDoctorOnDb(db, process.cwd(), "r1", false) as { exitCode: number; output: string };
    expect(out.exitCode).toBe(0);
    expect(out.output).toContain("run r1");
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
