import { describe, expect, test } from "bun:test";
import type { EngineHooks } from "../src/graph/engine/hook-guard.ts";
import { runWithHooksCleanup, type SignalCleanupTarget } from "../src/runtime/hooks-home.ts";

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

describe("no-hooks signal cleanup aborts the run first", () => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    test(`aborts fn's signal before closing language servers and re-raises ${signal}`, async () => {
      const fake = makeSignalTarget();
      let seen: AbortSignal | undefined;
      let closed = 0;
      let abortedAtClose = false;
      const result = await runWithHooksCleanup(
        undefined,
        async (runSignal) => {
          seen = runSignal;
          expect(runSignal).toBeInstanceOf(AbortSignal);
          fake.emit(signal);
          expect(runSignal?.aborted).toBe(true);
          await fake.killPromise;
          return "finished";
        },
        {
          lsp: { config: { enabled: true, servers: {} } },
          closeLanguageServers: async () => {
            closed++;
            abortedAtClose = seen?.aborted === true;
          },
          signalTarget: fake.target,
        },
      );
      expect(result).toBe("finished");
      expect(closed).toBe(1);
      expect(abortedAtClose).toBe(true);
      expect(fake.killed).toEqual([signal]);
      expect(fake.count("SIGINT")).toBe(0);
      expect(fake.count("SIGTERM")).toBe(0);
    });
  }

  test("with servers off and no hooks fn gets no signal and no handler is installed", async () => {
    const fake = makeSignalTarget();
    let seen: AbortSignal | undefined | "unset" = "unset";
    await runWithHooksCleanup(
      undefined,
      async (signal) => {
        seen = signal;
        return "plain";
      },
      { signalTarget: fake.target },
    );
    expect(seen).toBeUndefined();
    expect(fake.count("SIGINT")).toBe(0);
    expect(fake.count("SIGTERM")).toBe(0);

    seen = "unset";
    await runWithHooksCleanup(
      undefined,
      async (signal) => {
        seen = signal;
        return "plain";
      },
      { lsp: { config: { enabled: false, servers: {} } }, signalTarget: fake.target },
    );
    expect(seen).toBeUndefined();
    expect(fake.count("SIGINT")).toBe(0);
    expect(fake.count("SIGTERM")).toBe(0);
  });
});

test("with hooks a second Ctrl+C is left to end the process", async () => {
  const fake = makeSignalTarget();
  await runWithHooksCleanup(
    {} as EngineHooks,
    async () => {
      expect(fake.count("SIGINT")).toBe(1);
      fake.emit("SIGINT");
      expect(fake.count("SIGINT")).toBe(0);
      expect(fake.count("SIGTERM")).toBe(1);
    },
    { signalTarget: fake.target },
  );
  expect(fake.count("SIGTERM")).toBe(0);
});
