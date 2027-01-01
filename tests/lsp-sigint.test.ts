import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive } from "../src/core/state-dir.ts";
import {
  installSignalCleanup,
  runWithHooksCleanup,
  type SignalCleanupTarget,
} from "../src/runtime/hooks-home.ts";

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeSignalTarget() {
  const listeners = new Map<"SIGINT" | "SIGTERM", Set<() => void>>([
    ["SIGINT", new Set()],
    ["SIGTERM", new Set()],
  ]);
  const killed: string[] = [];
  let onKill: (signal: string) => void = () => {};
  const killPromise = new Promise<string>((resolve) => {
    onKill = resolve;
  });
  const target: SignalCleanupTarget = {
    on: (signal, listener) => listeners.get(signal)!.add(listener),
    off: (signal, listener) => listeners.get(signal)!.delete(listener),
    kill: (signal) => {
      killed.push(signal);
      onKill(signal);
    },
  };
  return {
    target,
    killed,
    killPromise,
    count: (signal: "SIGINT" | "SIGTERM") => listeners.get(signal)!.size,
    emit: (signal: "SIGINT" | "SIGTERM") => {
      for (const listener of [...listeners.get(signal)!]) listener();
    },
  };
}

function exited(proc: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => proc.once("exit", (code, signal) => resolve({ code, signal })));
}

async function waitForFile(path: string, timeoutMs = 8_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return readFileSync(path, "utf8").trim();
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function waitUntilDead(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) await new Promise((r) => setTimeout(r, 25));
  return !isPidAlive(pid);
}

describe("language server signal cleanup", () => {
  test("closes once, removes its listeners, then re-raises the same signal", async () => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const fake = makeSignalTarget();
      let closes = 0;
      const remove = installSignalCleanup(async () => {
        closes++;
        throw new Error("close failed");
      }, fake.target);
      expect(fake.count("SIGINT")).toBe(1);
      expect(fake.count("SIGTERM")).toBe(1);
      fake.emit(signal);
      expect(await fake.killPromise).toBe(signal);
      expect(closes).toBe(1);
      expect(fake.killed).toEqual([signal]);
      expect(fake.count("SIGINT")).toBe(0);
      expect(fake.count("SIGTERM")).toBe(0);
      remove();
      expect(fake.killed).toEqual([signal]);
    }
  });

  test("runWithHooksCleanup installs handlers only with language servers on and no hooks", async () => {
    const baseSigint = process.listenerCount("SIGINT");
    const baseSigterm = process.listenerCount("SIGTERM");
    await runWithHooksCleanup(undefined, async () => "plain");
    expect(process.listenerCount("SIGINT")).toBe(baseSigint);
    expect(process.listenerCount("SIGTERM")).toBe(baseSigterm);
    await runWithHooksCleanup(
      undefined,
      async () => {
        expect(process.listenerCount("SIGINT")).toBe(baseSigint);
        expect(process.listenerCount("SIGTERM")).toBe(baseSigterm);
      },
      { lsp: { config: { enabled: false, servers: {} } } },
    );
    let inside: [number, number] = [0, 0];
    await runWithHooksCleanup(
      undefined,
      async () => {
        inside = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
      },
      { lsp: { config: { enabled: true, servers: {} } }, closeLanguageServers: async () => undefined },
    );
    expect(inside).toEqual([baseSigint + 1, baseSigterm + 1]);
    expect(process.listenerCount("SIGINT")).toBe(baseSigint);
    expect(process.listenerCount("SIGTERM")).toBe(baseSigterm);
  });

  test("runWithHooksCleanup closes language servers on SIGINT and re-raises the signal", async () => {
    const realKill = process.kill;
    const signals: Array<string | number | undefined> = [];
    let closed = 0;
    let resolveKilled!: () => void;
    const killed = new Promise<void>((resolve) => {
      resolveKilled = resolve;
    });
    process.kill = ((pid: number, signal?: string | number) => {
      if (pid === process.pid) {
        signals.push(signal);
        resolveKilled();
        return true;
      }
      return realKill.call(process, pid, signal as never);
    }) as typeof process.kill;
    try {
      await runWithHooksCleanup(
        undefined,
        async () => {
          process.emit("SIGINT", "SIGINT");
          await killed;
        },
        {
          lsp: { config: { enabled: true, servers: {} } },
          closeLanguageServers: async () => {
            closed++;
          },
        },
      );
    } finally {
      process.kill = realKill;
    }
    expect(closed).toBe(1);
    expect(signals).toEqual(["SIGINT"]);
  });

  test.skipIf(process.platform === "win32")(
    "a child process closes the language server on SIGINT and keeps its usual exit result",
    async () => {
      const base = mkdtempSync(join(tmpdir(), "koichi-lsp-sigint-"));
      temps.push(base);
      const root = join(base, "proj");
      const stateDir = join(base, "state");
      mkdirSync(root, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
      const pidFile = join(base, "server.pid");
      const readyFile = join(base, "ready");
      const controlReady = join(base, "control-ready");
      const hooksUrl = new URL("../src/runtime/hooks-home.ts", import.meta.url).href;
      const managerUrl = new URL("../src/index/lsp/manager.ts", import.meta.url).href;
      const fakeServer = join(import.meta.dir, "fixtures", "lsp", "fake-server.mjs");
      const childScript = join(base, "child.ts");
      writeFileSync(
        childScript,
        `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { touch } from ${JSON.stringify(managerUrl)};
import { runWithHooksCleanup } from ${JSON.stringify(hooksUrl)};
const [root, stateDir, pidFile, readyFile, fakeServer] = process.argv.slice(2);
const row = { name: "tsgo", program: "tsgo", args: ["--lsp", "--stdio"], languages: [{ ext: "ts", languageId: "typescript" }], priority: 5, tested: true };
touch({
  root,
  abs: join(root, "a.ts"),
  server: { row, resolved: { ok: true, file: process.execPath, args: [fakeServer, "--pid-out=" + pidFile], program: fakeServer }, stateDir },
});
await runWithHooksCleanup(undefined, async () => {
  const deadline = Date.now() + 5000;
  while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  writeFileSync(readyFile, existsSync(pidFile) ? "ready" : "failed");
  await new Promise(() => {});
}, { lsp: { config: { enabled: true, servers: {} } } });
`,
        "utf8",
      );
      const controlScript = join(base, "control.ts");
      writeFileSync(
        controlScript,
        `
import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], String(process.pid));
await new Promise(() => {});
`,
        "utf8",
      );
      const child = spawn(process.execPath, [childScript, root, stateDir, pidFile, readyFile, fakeServer], {
        stdio: "ignore",
      });
      const control = spawn(process.execPath, [controlScript, controlReady], { stdio: "ignore" });
      const childExit = exited(child);
      const controlExit = exited(control);
      try {
        expect(await waitForFile(readyFile)).toBe("ready");
        expect(await waitForFile(controlReady)).toMatch(/^\d+$/);
        const serverPid = Number(readFileSync(pidFile, "utf8").trim());
        expect(serverPid).toBeGreaterThan(0);
        expect(isPidAlive(serverPid)).toBe(true);
        control.kill("SIGINT");
        const controlResult = await controlExit;
        child.kill("SIGINT");
        const childResult = await childExit;
        expect(childResult).toEqual(controlResult);
        expect(await waitUntilDead(serverPid)).toBe(true);
      } finally {
        for (const proc of [child, control]) {
          try {
            proc.kill("SIGKILL");
          } catch {}
        }
      }
    },
    20_000,
  );
});
