import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EngineHooks } from "../src/graph/engine/hook-guard.ts";
import {
  closeLanguageServers,
  status as singletonStatus,
  touch as singletonTouch,
} from "../src/index/lsp/manager.ts";
import { serverRow } from "../src/index/lsp/registry.ts";
import { runWithHooksCleanup, type SignalCleanupTarget } from "../src/runtime/hooks-home.ts";

const FAKE_SERVER = resolve(import.meta.dir, "fixtures", "lsp", "fake-server.mjs");
const temps: string[] = [];

afterEach(async () => {
  await closeLanguageServers().catch(() => undefined);
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timed out waiting for condition");
}

function makeSignalTarget() {
  const listeners = new Map<"SIGINT" | "SIGTERM", Set<() => void>>([
    ["SIGINT", new Set()],
    ["SIGTERM", new Set()],
  ]);
  const target: SignalCleanupTarget = {
    on: (signal, listener) => listeners.get(signal)!.add(listener),
    off: (signal, listener) => listeners.get(signal)!.delete(listener),
    kill: () => {},
  };
  return {
    target,
    count: (signal: "SIGINT" | "SIGTERM") => listeners.get(signal)!.size,
    emit: (signal: "SIGINT" | "SIGTERM") => {
      for (const listener of [...listeners.get(signal)!]) listener();
    },
  };
}

function tempProject() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "koichi-lsp-close-")));
  temps.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(state, { recursive: true });
  const file = join(root, "a.ts");
  writeFileSync(file, "export const a = 1;\n");
  return { base, root, state, file };
}

describe("language server close sharing", () => {
  test("closeLanguageServers returns one in-flight promise, ignores touch until done, then allows a new manager", async () => {
    const { root, state, file } = tempProject();
    const launch = {
      row: serverRow("tsgo")!,
      resolved: {
        ok: true as const,
        file: process.execPath,
        args: [FAKE_SERVER, "--mode=pull", "--slow-shutdown-ms=250"],
        program: FAKE_SERVER,
      },
      stateDir: state,
    };
    singletonTouch({ server: launch, root, abs: file });
    await waitFor(() => singletonStatus().some((s) => s.state === "ready"));

    const first = closeLanguageServers();
    const second = closeLanguageServers();
    expect(second).toBe(first);
    singletonTouch({ server: launch, root, abs: file });
    expect(singletonStatus()).toEqual([]);
    await Promise.all([first, second]);
    await Promise.resolve();
    expect(singletonStatus()).toEqual([]);

    singletonTouch({ server: launch, root, abs: file });
    await waitFor(() => singletonStatus().some((s) => s.state === "ready"));
    await closeLanguageServers();
    expect(singletonStatus()).toEqual([]);
  });

  test("hooks cleanup waits for in-flight language server close and swallows its error", async () => {
    const fake = makeSignalTarget();
    let started = false;
    let resolveClose!: () => void;
    const closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    let resolved = false;
    const run = runWithHooksCleanup(
      {} as EngineHooks,
      async (signal) => {
        fake.emit("SIGINT");
        expect(signal?.aborted).toBe(true);
        return "finished";
      },
      {
        lsp: { config: { enabled: true, servers: {} } },
        closeLanguageServers: () => {
          started = true;
          return closePromise;
        },
        signalTarget: fake.target,
      },
    ).then((value) => {
      resolved = true;
      return value;
    });
    await waitFor(() => started);
    await Promise.resolve();
    await Promise.resolve();
    expect(resolved).toBe(false);
    resolveClose();
    expect(await run).toBe("finished");
    expect(fake.count("SIGINT")).toBe(0);
    expect(fake.count("SIGTERM")).toBe(0);

    const failing = makeSignalTarget();
    const swallowed = await runWithHooksCleanup(
      {} as EngineHooks,
      async () => {
        failing.emit("SIGTERM");
        return "ok";
      },
      {
        lsp: { config: { enabled: true, servers: {} } },
        closeLanguageServers: async () => {
          throw new Error("close failed");
        },
        signalTarget: failing.target,
      },
    );
    expect(swallowed).toBe("ok");
  });
});
