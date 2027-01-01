import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  closeLanguageServers,
  createLspManager,
  filesChanged as singletonFilesChanged,
  onLanguageServerEvent,
  status as singletonStatus,
  stopServersByName as singletonStopServersByName,
  touch as singletonTouch,
  type LspFailedEvent,
  type LspLaunchSpec,
  type LspManager,
  type TimerHandle,
} from "../src/index/lsp/manager.ts";
import { relInsideRoot } from "../src/index/lsp/manager-docs.ts";
import { serverRow } from "../src/index/lsp/registry.ts";

const FAKE_SERVER = resolve(import.meta.dir, "fixtures", "lsp", "fake-server.mjs");
const temps: string[] = [];
const managers: LspManager[] = [];

function makeTemp(): { root: string; state: string; aux: string } {
  const base = mkdtempSync(join(tmpdir(), "koichi-lsp-mgr-"));
  temps.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  const aux = join(base, "aux");
  for (const d of [root, state, aux]) mkdirSync(d, { recursive: true });
  return { root, state, aux };
}

function makeLaunch(stateDir: string, extraArgs: string[], rowName = "tsgo"): LspLaunchSpec {
  const row = serverRow(rowName)!;
  return {
    row,
    resolved: {
      ok: true,
      file: process.execPath,
      args: [FAKE_SERVER, ...extraArgs],
      program: FAKE_SERVER,
    },
    stateDir,
  };
}

function makeManager(opts?: Parameters<typeof createLspManager>[0]): LspManager {
  const m = createLspManager(opts);
  managers.push(m);
  return m;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timed out waiting for condition");
}

function logHasMethod(logPath: string, method: string): boolean {
  if (!existsSync(logPath)) return false;
  const lines = readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
  return lines.some((line) => {
    try {
      return (JSON.parse(line) as { method?: string }).method === method;
    } catch {
      return false;
    }
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

class FakeClock {
  nowMs = 1_000;
  private nextId = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();

  now = (): number => this.nowMs;

  setTimer = (fn: () => void, ms: number): TimerHandle => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.nowMs + Math.max(0, ms), fn });
    return id;
  };

  clearTimer = (handle: TimerHandle): void => {
    this.timers.delete(handle as number);
  };

  advance(ms: number): void {
    this.nowMs += ms;
    const due = [...this.timers.entries()].filter(([, t]) => t.at <= this.nowMs).sort((a, b) => a[1].at - b[1].at);
    for (const [id, timer] of due) {
      if (!this.timers.has(id)) continue;
      this.timers.delete(id);
      timer.fn();
    }
  }
}

afterEach(async () => {
  await closeLanguageServers();
  while (managers.length > 0) await managers.pop()!.close();
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("LspManager", () => {
  for (const mode of ["pull", "push", "push-noversion"] as const) {
    test(`reports only new diagnostics and ignores line shifts (${mode})`, async () => {
      const { root, state } = makeTemp();
      const fileA = join(root, "a.ts");
      writeFileSync(fileA, "const a = 1; // BAD:old err\n");
      const mgr = makeManager();
      mgr.touch({ server: makeLaunch(state, [`--mode=${mode}`]), root, abs: fileA });
      await waitFor(() => mgr.status().some((s) => s.state === "ready"));

      const tok1 = await mgr.before({ root, abs: fileA });
      expect(tok1).not.toBeNull();
      writeFileSync(fileA, "\n\nconst a = 1; // BAD:old err\n");
      const shifted = await mgr.after(tok1, { abs: fileA });
      expect(shifted).toEqual({ shown: [], more: 0 });

      const tok2 = await mgr.before({ root, abs: fileA });
      expect(tok2).not.toBeNull();
      writeFileSync(fileA, "\n\nconst a = 1; // BAD:old err\nconst b = 2; // BAD:new err\n");
      const added = await mgr.after(tok2, { abs: fileA });
      expect(added?.more).toBe(0);
      expect(added?.shown.map((d) => d.message)).toEqual(["new err"]);
    });
  }

  test("returns null with no baseline and does not wait when server is not ready", async () => {
    const { root, state } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "const x = 1; // BAD:preexisting\n");
    const mgr = makeManager({ startLimitMs: 2000 });
    expect(await mgr.before({ root, abs: fileA })).toBeNull();
    expect(await mgr.after(null, { abs: fileA })).toBeNull();

    mgr.touch({ server: makeLaunch(state, ["--hang"]), root, abs: fileA });
    const t0 = Date.now();
    expect(await mgr.before({ root, abs: fileA })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(150);
  });

  test("before and after timeouts return null and keep server usable", async () => {
    const { root, state } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "// SLOW\n");
    const mgr = makeManager({ beforeTimeoutMs: 120, afterTimeoutMs: 150 });
    mgr.touch({ server: makeLaunch(state, ["--mode=pull", "--slow-on=SLOW", "--slow-ms=600"]), root, abs: fileA });
    await waitFor(() => mgr.status().some((s) => s.state === "ready"));

    const timedOut = await mgr.before({ root, abs: fileA });
    expect(timedOut).toBeNull();
    expect(mgr.status()[0]!.state).toBe("ready");

    writeFileSync(fileA, "const ok = 1;\n");
    const recovered = await mgr.before({ root, abs: fileA });
    expect(recovered).not.toBeNull();
    writeFileSync(fileA, "const ok = 1; // BAD:boom\n");
    const res = await mgr.after(recovered, { abs: fileA });
    expect(res?.shown.map((d) => d.message)).toEqual(["boom"]);
  });

  test("skips waiting after 3 consecutive timeouts until server answers again", async () => {
    const { root, state } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "// SLOW\n");
    const mgr = makeManager({ beforeTimeoutMs: 100, consecutiveTimeoutLimit: 3 });
    mgr.touch({ server: makeLaunch(state, ["--mode=pull", "--slow-on=SLOW", "--slow-ms=400"]), root, abs: fileA });
    await waitFor(() => mgr.status().some((s) => s.state === "ready"));

    expect(await mgr.before({ root, abs: fileA })).toBeNull();
    expect(await mgr.before({ root, abs: fileA })).toBeNull();
    expect(await mgr.before({ root, abs: fileA })).toBeNull();
    expect(mgr.status()[0]!.consecutiveTimeouts).toBe(3);

    const t0 = Date.now();
    expect(await mgr.before({ root, abs: fileA })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(60);

    writeFileSync(fileA, "const fast = 1;\n");
    await mgr.before({ root, abs: fileA });
    await waitFor(() => mgr.status()[0]!.consecutiveTimeouts === 0);
    const tok = await mgr.before({ root, abs: fileA });
    expect(tok).not.toBeNull();
  });

  test("hang restarts 3 times with backoff then marks server failed once", async () => {
    const { root, state, aux } = makeTemp();
    const fileA = join(root, "a.ts");
    const countFile = join(aux, "starts.txt");
    writeFileSync(fileA, "const a = 1;\n");
    const events: LspFailedEvent[] = [];
    const mgr = makeManager({
      startLimitMs: 600,
      maxRestarts: 3,
      backoffMs: () => 20,
      onEvent: (e) => events.push(e),
    });
    mgr.touch({ server: makeLaunch(state, ["--hang", `--count-file=${countFile}`]), root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "failed", 5000);
    expect(Number(readFileSync(countFile, "utf8").trim())).toBe(4);
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("failed");

    mgr.touch({ server: makeLaunch(state, ["--hang", `--count-file=${countFile}`]), root, abs: fileA });
    expect(Number(readFileSync(countFile, "utf8").trim())).toBe(4);
  });

  test("evicts oldest idle server for third server, never a busy one", async () => {
    const r1 = makeTemp();
    const r2 = makeTemp();
    const r3 = makeTemp();
    const f1 = join(r1.root, "a.ts");
    const f2 = join(r2.root, "a.ts");
    const f3 = join(r3.root, "a.ts");
    writeFileSync(f1, "// SLOW\n");
    writeFileSync(f2, "// SLOW\n");
    writeFileSync(f3, "const x = 1;\n");

    const mgr = makeManager({ maxServers: 2, beforeTimeoutMs: 300, evictAfterMs: 0 });
    mgr.touch({ server: makeLaunch(r1.state, ["--mode=pull", "--slow-on=SLOW", "--slow-ms=450"]), root: r1.root, abs: f1 });
    await waitFor(() => mgr.status().filter((s) => s.state === "ready").length === 1);
    mgr.touch({ server: makeLaunch(r2.state, ["--mode=pull", "--slow-on=SLOW", "--slow-ms=450"]), root: r2.root, abs: f2 });
    await waitFor(() => mgr.status().filter((s) => s.state === "ready").length === 2);

    const b1 = mgr.before({ root: r1.root, abs: f1 });
    const b2 = mgr.before({ root: r2.root, abs: f2 });
    await waitFor(() => mgr.status().filter((s) => s.inFlight > 0).length === 2);
    mgr.touch({ server: makeLaunch(r3.state, ["--mode=pull"]), root: r3.root, abs: f3 });
    expect(mgr.status().some((s) => s.root.toLowerCase() === r3.root.toLowerCase())).toBe(false);
    await Promise.all([b1, b2]);

    writeFileSync(f1, "const done = 1;\n");
    writeFileSync(f2, "const done = 2;\n");
    await mgr.before({ root: r2.root, abs: f2 });
    mgr.touch({ server: makeLaunch(r3.state, ["--mode=pull"]), root: r3.root, abs: f3 });
    await waitFor(() => mgr.status().some((s) => s.root.toLowerCase() === r3.root.toLowerCase() && s.state === "ready"));
    expect(mgr.status().filter((s) => s.state === "ready" || s.state === "starting")).toHaveLength(2);
    expect(mgr.status().some((s) => s.root.toLowerCase() === r1.root.toLowerCase())).toBe(false);
    expect(mgr.status().some((s) => s.root.toLowerCase() === r2.root.toLowerCase())).toBe(true);
  });

  test("stops idle server after 10 minutes on fake clock", async () => {
    const clock = new FakeClock();
    const { root, state } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "const a = 1;\n");
    const mgr = makeManager({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      idleTimeoutMs: 10 * 60 * 1000,
    });
    mgr.touch({ server: makeLaunch(state, ["--mode=pull"]), root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "ready");

    clock.advance(9 * 60 * 1000);
    expect(mgr.status()[0]?.state).toBe("ready");
    clock.advance(60 * 1000);
    expect(mgr.status()).toEqual([]);
  });

  test("keeps four servers for different roots without a maxServers setting", async () => {
    const roots = [makeTemp(), makeTemp(), makeTemp(), makeTemp()];
    const files = roots.map((r, i) => {
      const file = join(r.root, `f${i}.ts`);
      writeFileSync(file, `const v${i} = ${i};\n`);
      return file;
    });
    const mgr = makeManager();
    roots.forEach((r, i) => {
      mgr.touch({ server: makeLaunch(r.state, ["--mode=pull"]), root: r.root, abs: files[i]! });
    });
    await waitFor(() => mgr.status().filter((s) => s.state === "ready").length === 4);
    expect(mgr.status().map((s) => s.state)).toEqual(["ready", "ready", "ready", "ready"]);
    expect(new Set(mgr.status().map((s) => s.root.toLowerCase())).size).toBe(4);
  });

  test("syncs external disk changes and isolates concurrent edits", async () => {
    const { root, state } = makeTemp();
    const fileA = join(root, "a.ts");
    const fileB = join(root, "b.ts");
    writeFileSync(fileA, "const a = 1;\n");
    writeFileSync(fileB, "const b = 1;\n");
    const mgr = makeManager();
    const spec = makeLaunch(state, ["--mode=pull"]);
    mgr.touch({ server: spec, root, abs: fileA });
    mgr.touch({ server: spec, root, abs: fileB });
    await waitFor(() => mgr.status()[0]?.state === "ready");

    writeFileSync(fileB, "const b = 1; // BAD:external\n");
    const tokA = await mgr.before({ root, abs: fileA });
    const tokB = await mgr.before({ root, abs: fileB });
    expect(tokA).not.toBeNull();
    expect(tokB).not.toBeNull();

    writeFileSync(fileB, "const b = 1; // BAD:external\nconst c = 2; // BAD:from b\n");
    writeFileSync(fileA, "const a = 1; // BAD:from a\n");
    const [resA, resB] = await Promise.all([
      mgr.after(tokA, { abs: fileA }),
      mgr.after(tokB, { abs: fileB }),
    ]);
    expect(resA?.shown.map((d) => d.message)).toEqual(["from a"]);
    expect(resB?.shown.map((d) => d.message)).toEqual(["from b"]);
  });

  test("never sends binary or .env files and leaves no process alive after close", async () => {
    const { root, state, aux } = makeTemp();
    const envFile = join(root, ".env");
    const binFile = join(root, "bin.ts");
    const okFile = join(root, "ok.ts");
    const pidFile = join(aux, "pid.txt");
    writeFileSync(envFile, "SECRET=1\n");
    writeFileSync(binFile, Buffer.from([0, 1, 2, 3]));
    writeFileSync(okFile, "const ok = 1;\n");

    const mgr = makeManager();
    const spec = makeLaunch(state, ["--mode=pull", `--pid-out=${pidFile}`]);
    mgr.touch({ server: spec, root, abs: envFile });
    mgr.touch({ server: spec, root, abs: binFile });
    expect(mgr.status()).toEqual([]);

    mgr.touch({ server: spec, root, abs: okFile });
    await waitFor(() => mgr.status()[0]?.state === "ready");
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(0);
    mgr.filesChanged(root, [{ abs: okFile, type: "deleted" }]);
    expect(mgr.status()[0]?.openDocs).toBe(0);
    await mgr.close();
    expect(mgr.status()).toEqual([]);
    expect(isPidAlive(pid)).toBe(false);
  });

  test("stopServer stops a running server and leaves no orphaned child process", async () => {
    const { root, state, aux } = makeTemp();
    const fileA = join(root, "a.ts");
    const pidFile = join(aux, "pid.txt");
    writeFileSync(fileA, "const a = 1;\n");
    const mgr = makeManager();
    mgr.touch({ server: makeLaunch(state, ["--mode=pull", `--pid-out=${pidFile}`]), root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "ready");
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(0);
    await mgr.stopServer("tsgo", root, "approval revoked");
    expect(mgr.status()).toEqual([]);
    expect(isPidAlive(pid)).toBe(false);
  });

  test("singleton manager accepts new touch after closeLanguageServers without creating on status or filesChanged", async () => {
    const { root, state } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "const a = 1;\n");
    expect(singletonStatus()).toEqual([]);
    singletonFilesChanged(root, [{ abs: fileA, type: "changed" }]);
    expect(singletonStatus()).toEqual([]);

    singletonTouch({ server: makeLaunch(state, ["--mode=pull"]), root, abs: fileA });
    await waitFor(() => singletonStatus()[0]?.state === "ready");
    await closeLanguageServers();
    expect(singletonStatus()).toEqual([]);
    singletonFilesChanged(root, [{ abs: fileA, type: "changed" }]);
    expect(singletonStatus()).toEqual([]);

    singletonTouch({ server: makeLaunch(state, ["--mode=pull"]), root, abs: fileA });
    await waitFor(() => singletonStatus()[0]?.state === "ready");
    await closeLanguageServers();
    expect(singletonStatus()).toEqual([]);
  });

  test("launch throw inside touch and backoff timer retries cleanly then marks failed", async () => {
    const { root, aux } = makeTemp();
    const badStateDir = join(aux, "not-a-dir");
    writeFileSync(badStateDir, "file");
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "const a = 1;\n");
    const events: LspFailedEvent[] = [];
    const mgr = makeManager({
      maxRestarts: 3,
      backoffMs: () => 10,
      onEvent: (e) => events.push(e),
    });

    mgr.touch({ server: makeLaunch(badStateDir, ["--mode=pull"]), root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "failed", 2000);
    expect(mgr.status()[0]?.restarts).toBe(4);
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("failed");
  });

  test("backoff entry counts toward limit and keeps restart count across eviction and idle stop", async () => {
    const clock = new FakeClock();
    const r1 = makeTemp();
    const r2 = makeTemp();
    const f1 = join(r1.root, "a.ts");
    const f2 = join(r2.root, "a.ts");
    writeFileSync(f1, "const a = 1;\n");
    writeFileSync(f2, "const b = 1;\n");

    const mgr = makeManager({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      maxServers: 1,
      evictAfterMs: 60_000,
      idleTimeoutMs: 10 * 60 * 1000,
      backoffMs: () => 120_000,
    });
    mgr.touch({ server: makeLaunch(r1.state, ["--mode=pull", "--crash-after-init"]), root: r1.root, abs: f1 });
    await waitFor(() => mgr.status().some((s) => s.state === "backoff" && s.restarts === 1));

    // While r1 is in backoff and recently used, it reserves the slot so r2 cannot start yet.
    mgr.touch({ server: makeLaunch(r2.state, ["--mode=pull"]), root: r2.root, abs: f2 });
    expect(mgr.status().map((s) => s.root.toLowerCase())).toEqual([r1.root.toLowerCase()]);

    // Once r1 has been unused for evictAfterMs, r2 evicts it, and r1 keeps restarts === 1.
    clock.advance(60_000);
    mgr.touch({ server: makeLaunch(r2.state, ["--mode=pull"]), root: r2.root, abs: f2 });
    await waitFor(() => mgr.status().some((s) => s.root.toLowerCase() === r2.root.toLowerCase() && s.state === "ready"));

    await mgr.stopServer("tsgo", r2.root, "done");
    mgr.touch({ server: makeLaunch(r1.state, ["--mode=pull"]), root: r1.root, abs: f1 });
    await waitFor(() => mgr.status().some((s) => s.root.toLowerCase() === r1.root.toLowerCase() && s.state === "ready"));
    expect(mgr.status().find((s) => s.root.toLowerCase() === r1.root.toLowerCase())?.restarts).toBe(1);

    clock.advance(10 * 60 * 1000);
    expect(mgr.status()).toEqual([]);
    mgr.touch({ server: makeLaunch(r1.state, ["--mode=pull"]), root: r1.root, abs: f1 });
    await waitFor(() => mgr.status().some((s) => s.root.toLowerCase() === r1.root.toLowerCase() && s.state === "ready"));
    expect(mgr.status().find((s) => s.root.toLowerCase() === r1.root.toLowerCase())?.restarts).toBe(1);
  });

  test("waits for evicted server to exit before starting replacement and cancels if stopped while waiting", async () => {
    const r1 = makeTemp();
    const r2 = makeTemp();
    const f1 = join(r1.root, "a.ts");
    const f2 = join(r2.root, "a.ts");
    const pid1File = join(r1.aux, "pid1.txt");
    const pid2File = join(r2.aux, "pid2.txt");
    writeFileSync(f1, "const a = 1;\n");
    writeFileSync(f2, "const b = 1;\n");

    const mgr = makeManager({ maxServers: 1, shutdownTimeoutMs: 1000, evictAfterMs: 0 });
    mgr.touch({ server: makeLaunch(r1.state, ["--mode=pull", "--slow-shutdown-ms=250", `--pid-out=${pid1File}`]), root: r1.root, abs: f1 });
    await waitFor(() => mgr.status()[0]?.state === "ready");
    const pid1 = Number(readFileSync(pid1File, "utf8").trim());

    mgr.touch({ server: makeLaunch(r2.state, ["--mode=pull", `--pid-out=${pid2File}`]), root: r2.root, abs: f2 });
    expect(mgr.status()[0]?.state).toBe("starting");
    expect(isPidAlive(pid1)).toBe(true);
    expect(existsSync(pid2File)).toBe(false);

    await waitFor(() => existsSync(pid2File), 3000);
    expect(isPidAlive(pid1)).toBe(false);
    await waitFor(() => mgr.status()[0]?.state === "ready");

    const r3 = makeTemp();
    const f3 = join(r3.root, "a.ts");
    const pid3File = join(r3.aux, "pid3.txt");
    writeFileSync(f3, "const c = 1;\n");
    await mgr.stopServer("tsgo", r2.root, "reset");
    mgr.touch({ server: makeLaunch(r1.state, ["--mode=pull", "--slow-shutdown-ms=250"]), root: r1.root, abs: f1 });
    await waitFor(() => mgr.status()[0]?.state === "ready");
    mgr.touch({ server: makeLaunch(r3.state, ["--mode=pull", `--pid-out=${pid3File}`]), root: r3.root, abs: f3 });
    expect(mgr.status()[0]?.state).toBe("starting");
    await mgr.stopServer("tsgo", r3.root, "revoked");
    await waitFor(() => mgr.status().length === 0, 2000);
    expect(existsSync(pid3File)).toBe(false);
  });

  test("does not evict an idle server used less than evictAfterMs ago", async () => {
    const clock = new FakeClock();
    const r1 = makeTemp();
    const r2 = makeTemp();
    const f1 = join(r1.root, "a.ts");
    const f2 = join(r2.root, "a.ts");
    writeFileSync(f1, "const a = 1;\n");
    writeFileSync(f2, "const b = 1;\n");

    const mgr = makeManager({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      maxServers: 1,
      evictAfterMs: 60_000,
    });
    mgr.touch({ server: makeLaunch(r1.state, ["--mode=pull"]), root: r1.root, abs: f1 });
    await waitFor(() => mgr.status()[0]?.state === "ready");

    clock.advance(59_000);
    mgr.touch({ server: makeLaunch(r2.state, ["--mode=pull"]), root: r2.root, abs: f2 });
    expect(mgr.status().map((s) => s.root.toLowerCase())).toEqual([r1.root.toLowerCase()]);

    clock.advance(1_000);
    mgr.touch({ server: makeLaunch(r2.state, ["--mode=pull"]), root: r2.root, abs: f2 });
    await waitFor(() => mgr.status()[0]?.root.toLowerCase() === r2.root.toLowerCase() && mgr.status()[0]?.state === "ready");
  });

  test("stops and restarts a server silent for hangMs after 3 consecutive timeouts", async () => {
    const clock = new FakeClock();
    const { root, state } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "const a = 1;\n");

    const mgr = makeManager({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      beforeTimeoutMs: 60,
      consecutiveTimeoutLimit: 3,
      hangMs: 60_000,
      backoffMs: () => 25,
    });
    mgr.touch({ server: makeLaunch(state, ["--mode=pull", "--hang-after-init"]), root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "ready");

    expect(await mgr.before({ root, abs: fileA })).toBeNull();
    expect(await mgr.before({ root, abs: fileA })).toBeNull();
    expect(await mgr.before({ root, abs: fileA })).toBeNull();
    expect(mgr.status()[0]?.consecutiveTimeouts).toBe(3);

    clock.advance(59_000);
    expect(await mgr.before({ root, abs: fileA })).toBeNull();
    expect(mgr.status()[0]?.state).toBe("ready");

    clock.advance(1_000);
    expect(await mgr.before({ root, abs: fileA })).toBeNull();
    await waitFor(() => mgr.status()[0]?.lastError === "stopped answering");
    expect(mgr.status()[0]?.restarts).toBe(1);
    clock.advance(25);
    await waitFor(() => mgr.status()[0]?.state === "ready");
  });

  test("new ENOENT file gets empty baseline without querying server and reports new and sibling errors", async () => {
    const { root, state, aux } = makeTemp();
    const logPath = join(aux, "log.jsonl");
    const fileA = join(root, "a.ts");
    const newFile = join(root, "new.ts");
    const dirTs = join(root, "folder.ts");
    const missingEnv = join(root, ".env");
    writeFileSync(fileA, "export const ok = 1;\n");
    mkdirSync(dirTs);

    const mgr = makeManager();
    mgr.touch({ server: makeLaunch(state, ["--mode=pull", `--log=${logPath}`]), root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "ready");
    await waitFor(() => logHasMethod(logPath, "textDocument/didOpen"));

    expect(await mgr.before({ root, abs: dirTs })).toBeNull();
    expect(await mgr.before({ root, abs: missingEnv })).toBeNull();
    expect(await mgr.before({ root, abs: join(aux, "outside.ts") })).toBeNull();

    const beforeCount = readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
    const tok = await mgr.before({ root, abs: newFile });
    expect(tok).not.toBeNull();
    expect(tok?.byFile.get("new.ts")?.diagnostics).toEqual([]);
    expect(tok?.byFile.has("a.ts")).toBe(true);
    const afterLog = readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean).slice(beforeCount);
    expect(afterLog.filter((l) => l.includes("didOpen"))).toEqual([]);

    writeFileSync(newFile, "// BAD:new file error\n// XBAD:a.ts:broke sibling\n");
    const res = await mgr.after(tok, { abs: newFile });
    expect(res?.shown.map((d) => `${d.file}:${d.message}`)).toEqual([
      "new.ts:new file error",
      "a.ts:broke sibling",
    ]);
  });

  test("push mode waits up to siblingSettleMs for delayed sibling pushes and ignores missing pushes", async () => {
    const { root, state } = makeTemp();
    const fileA = join(root, "a.py");
    const fileB = join(root, "b.py");
    writeFileSync(fileA, "def f(): pass\n");
    writeFileSync(fileB, "f()\n");

    const mgr = makeManager({ siblingSettleMs: 300 });
    const spec = makeLaunch(state, ["--mode=push", "--sibling-delay-ms=70"], "pyright");
    mgr.touch({ server: spec, root, abs: fileA });
    mgr.touch({ server: spec, root, abs: fileB });
    await waitFor(() => mgr.status()[0]?.state === "ready");

    const tok = await mgr.before({ root, abs: fileA });
    expect(tok).not.toBeNull();
    writeFileSync(fileA, "def g(): pass\n# XBAD:b.py:missing import f\n");
    const res = await mgr.after(tok, { abs: fileA });
    expect(res?.shown.map((d) => `${d.file}:${d.message}`)).toEqual(["b.py:missing import f"]);

    const tok2 = await mgr.before({ root, abs: fileA });
    writeFileSync(fileA, "def g(): pass\n# XBAD:b.py:missing import f\n# ok\n");
    const res2 = await mgr.after(tok2, { abs: fileA });
    expect(res2?.shown).toEqual([]);
  });

  test("push mode ignores a sibling push arriving later than siblingSettleMs", async () => {
    const { root, state } = makeTemp();
    const fileA = join(root, "a.py");
    const fileB = join(root, "b.py");
    writeFileSync(fileA, "def f(): pass\n");
    writeFileSync(fileB, "f()\n");

    const mgr = makeManager({ siblingSettleMs: 60 });
    const spec = makeLaunch(state, ["--mode=push", "--sibling-delay-ms=250"], "pyright");
    mgr.touch({ server: spec, root, abs: fileA });
    mgr.touch({ server: spec, root, abs: fileB });
    await waitFor(() => mgr.status()[0]?.state === "ready");

    const tok = await mgr.before({ root, abs: fileA });
    writeFileSync(fileA, "def g(): pass\n# XBAD:b.py:too late\n");
    const t0 = Date.now();
    const res = await mgr.after(tok, { abs: fileA });
    expect(Date.now() - t0).toBeLessThan(220);
    expect(res?.shown).toEqual([]);
  });

  test("relInsideRoot refuses paths outside root including other Windows drives", () => {
    const { root } = makeTemp();
    const neverFloor = () => false;
    expect(relInsideRoot(root, join(root, "a.ts"), neverFloor)?.rel).toBe("a.ts");
    expect(relInsideRoot(root, root, neverFloor)).toBeNull();
    if (process.platform === "win32") {
      const otherDrive = root[0]?.toUpperCase() === "C" ? "Z:\\other\\a.ts" : "C:\\other\\a.ts";
      expect(relInsideRoot(root, otherDrive, neverFloor)).toBeNull();
    } else {
      expect(relInsideRoot(root, "/other/a.ts", neverFloor)).toBeNull();
    }
  });

  test("default manager event listener survives closeLanguageServers and unsubscribes cleanly", async () => {
    const { root, state } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "export const a = 1;\n");
    const events: LspFailedEvent[] = [];
    const off = onLanguageServerEvent((e) => events.push(e));
    try {
      await closeLanguageServers();
      singletonTouch({ server: makeLaunch(state, ["--crash"]), root, abs: fileA });
      await waitFor(() => events.length === 1, 12_000);
      expect(events[0]?.name).toBe("tsgo");
      off();
      await closeLanguageServers();
      singletonTouch({ server: makeLaunch(state, ["--crash"]), root, abs: fileA });
      await waitFor(() => singletonStatus().some((s) => s.state === "failed"), 12_000);
      expect(events).toHaveLength(1);
    } finally {
      off();
    }
  }, 25_000);

  test("stopServersByName stops matching servers across roots", async () => {
    const a = makeTemp();
    const b = makeTemp();
    const fileA = join(a.root, "a.ts");
    const fileB = join(b.root, "b.ts");
    writeFileSync(fileA, "export const a = 1;\n");
    writeFileSync(fileB, "export const b = 1;\n");
    singletonTouch({ server: makeLaunch(a.state, ["--mode=pull"], "tsgo"), root: a.root, abs: fileA });
    singletonTouch({ server: makeLaunch(b.state, ["--mode=pull"], "tsgo"), root: b.root, abs: fileB });
    await waitFor(() => singletonStatus().filter((s) => s.state === "ready").length === 2);
    await singletonStopServersByName("tsgo", "revoked");
    expect(singletonStatus()).toEqual([]);
  });

  test("touch replaces server and resets restart count when launch spec changes", async () => {
    const { root, state, aux } = makeTemp();
    const fileA = join(root, "a.ts");
    const pid1 = join(aux, "pid1.txt");
    const pid2 = join(aux, "pid2.txt");
    writeFileSync(fileA, "export const a = 1;\n");
    const mgr = makeManager({ backoffMs: () => 10, maxRestarts: 2 });

    const crashSpec = makeLaunch(state, ["--crash", `--pid-out=${pid1}`]);
    mgr.touch({ server: crashSpec, root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "failed");
    expect(mgr.status()[0]?.restarts).toBe(3);

    const goodSpec = makeLaunch(state, ["--mode=pull", `--pid-out=${pid2}`]);
    mgr.touch({ server: goodSpec, root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "ready");
    expect(mgr.status()[0]?.restarts).toBe(0);
    const oldPid = Number(readFileSync(pid2, "utf8").trim());
    const tok = await mgr.before({ root, abs: fileA });
    expect(tok).not.toBeNull();

    const envSpec: LspLaunchSpec = {
      ...goodSpec,
      env: { ...process.env, PATH: process.env.PATH ?? "" },
    };
    mgr.touch({ server: envSpec, root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "ready" && !isPidAlive(oldPid));
    expect(await mgr.after(tok, { abs: fileA })).toBeNull();
  });

  test("after returns null when preContent or preSha256 disagrees with baseline editedContent", async () => {
    const { root, state } = makeTemp();
    const fileA = join(root, "a.ts");
    const newFile = join(root, "new.ts");
    writeFileSync(fileA, "export const a = 1;\n");
    const mgr = makeManager();
    mgr.touch({ server: makeLaunch(state, ["--mode=pull"]), root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "ready");

    const tok = await mgr.before({ root, abs: fileA });
    expect(tok).not.toBeNull();
    writeFileSync(fileA, "// BAD:boom\n");
    expect(await mgr.after(tok, { abs: fileA, preContent: "export const a = 2;\n" })).toBeNull();
    expect(await mgr.after(tok, { abs: fileA, preSha256: null })).toBeNull();

    const tokNew = await mgr.before({ root, abs: newFile });
    expect(tokNew).not.toBeNull();
    writeFileSync(newFile, "// BAD:boom\n");
    expect(await mgr.after(tokNew, { abs: newFile, preSha256: "0".repeat(64) })).toBeNull();
    const matched = await mgr.after(tokNew, { abs: newFile, preSha256: null });
    expect(matched?.shown.map((d) => d.message)).toEqual(["boom"]);
  });

  test("before and after respect serverName so a second server for the same file type never answers", async () => {
    const { root, state } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "export const a = 1;\n");
    const mgr = makeManager();
    mgr.touch({ server: makeLaunch(state, ["--mode=pull"], "typescript"), root, abs: fileA });
    await waitFor(() => mgr.status().some((s) => s.name === "typescript" && s.state === "ready"));

    expect(await mgr.before({ root, abs: fileA, serverName: "tsgo" })).toBeNull();
    const tok = await mgr.before({ root, abs: fileA, serverName: "typescript" });
    expect(tok).not.toBeNull();
    writeFileSync(fileA, "// BAD:oops\n");
    expect(await mgr.after(tok, { abs: fileA, serverName: "tsgo" })).toBeNull();
    const res = await mgr.after(tok, { abs: fileA, serverName: "typescript" });
    expect(res?.shown.map((d) => d.message)).toEqual(["oops"]);
  });

  test("filesChanged over 1000 entries stops that root server cleanly without counting as a restart or failure", async () => {
    const a = makeTemp();
    const b = makeTemp();
    const fileA = join(a.root, "a.ts");
    const fileB = join(b.root, "b.ts");
    writeFileSync(fileA, "export const a = 1;\n");
    writeFileSync(fileB, "export const b = 1;\n");
    const failedEvents: LspFailedEvent[] = [];
    const mgr = makeManager({ onEvent: (e) => failedEvents.push(e) });
    mgr.touch({ server: makeLaunch(a.state, ["--mode=pull"], "tsgo"), root: a.root, abs: fileA });
    mgr.touch({ server: makeLaunch(b.state, ["--mode=pull"], "tsgo"), root: b.root, abs: fileB });
    await waitFor(() => mgr.status().filter((s) => s.state === "ready").length === 2);

    const many = Array.from({ length: 1001 }, (_, i) => ({ abs: join(a.root, `f${i}.ts`), type: "changed" as const }));
    mgr.filesChanged(a.root, many);
    expect(mgr.status().map((s) => s.root)).toEqual([b.root]);
    expect(failedEvents).toEqual([]);

    mgr.touch({ server: makeLaunch(a.state, ["--mode=pull"], "tsgo"), root: a.root, abs: fileA });
    await waitFor(() => mgr.status().filter((s) => s.state === "ready").length === 2);
    expect(mgr.status().find((s) => s.root === a.root)?.restarts).toBe(0);
    expect(failedEvents).toEqual([]);
  });

  test("filesChanged over 1000 entries does not revive a failed server", async () => {
    const { root, state } = makeTemp();
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "export const a = 1;\n");
    const mgr = makeManager({ maxRestarts: 0 });
    const spec = makeLaunch(state, ["--mode=pull", "--crash-after-init"]);
    mgr.touch({ server: spec, root, abs: fileA });
    await waitFor(() => mgr.status()[0]?.state === "failed");

    mgr.filesChanged(root, Array.from({ length: 1001 }, (_, i) => ({ abs: join(root, `f${i}.ts`), type: "changed" as const })));
    mgr.touch({ server: spec, root, abs: fileA });
    expect(mgr.status().map((s) => s.state)).toEqual(["failed"]);
  });

  test("queues filesChanged while starting and flushes on ready, stopping cleanly over 1000 queued", async () => {
    const { root, state, aux } = makeTemp();
    const logPath = join(aux, "queued.jsonl");
    const fileA = join(root, "a.ts");
    const fileNew = join(root, "created.ts");
    writeFileSync(fileA, "export const a = 1;\n");
    writeFileSync(fileNew, "export const c = 1;\n");

    const failedEvents: LspFailedEvent[] = [];
    const mgr = makeManager({ onEvent: (e) => failedEvents.push(e) });
    mgr.touch({ server: makeLaunch(state, ["--mode=pull", `--log=${logPath}`]), root, abs: fileA });
    expect(mgr.status()[0]?.state).toBe("starting");
    mgr.filesChanged(root, [{ abs: fileNew, type: "created" }]);

    await waitFor(() => mgr.status()[0]?.state === "ready");
    await waitFor(() => logHasMethod(logPath, "workspace/didChangeWatchedFiles"));
    await waitFor(() => logHasMethod(logPath, "textDocument/didOpen"));
    const lines = readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
    const watchedIdx = lines.findIndex((l) => l.includes("workspace/didChangeWatchedFiles"));
    const openIdx = lines.findIndex((l) => l.includes("textDocument/didOpen"));
    expect(watchedIdx).toBeGreaterThanOrEqual(0);
    expect(openIdx).toBeGreaterThan(watchedIdx);
    await mgr.close();

    // Overflowing the 1000 cap across multiple calls while starting stops cleanly without restart or failure.
    const mgr2 = makeManager({ onEvent: (e) => failedEvents.push(e) });
    mgr2.touch({ server: makeLaunch(state, ["--mode=pull"]), root, abs: fileA });
    expect(mgr2.status()[0]?.state).toBe("starting");
    const batch1 = Array.from({ length: 600 }, (_, i) => ({ abs: join(root, `a${i}.ts`), type: "created" as const }));
    const batch2 = Array.from({ length: 401 }, (_, i) => ({ abs: join(root, `b${i}.ts`), type: "created" as const }));
    mgr2.filesChanged(root, batch1);
    expect(mgr2.status()[0]?.state).toBe("starting");
    mgr2.filesChanged(root, batch2);
    expect(mgr2.status()).toEqual([]);
    expect(failedEvents).toEqual([]);
  });
});
