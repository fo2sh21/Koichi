import { expect, test } from "bun:test";
import type { HookSet } from "../src/hooks/set.ts";
import { runJanitors, type JanitorResult } from "../src/hooks/janitor.ts";
import type { OutsideLauncher } from "../src/outside/launch.ts";

test("a janitor that finishes as the run is stopped is recorded once, under the hash that ran", async () => {
  const stop = new AbortController();
  const set = {
    look: () => [{ state: "approved", hash: "a".repeat(64), hook: { item: { name: "fmt" }, timeoutMs: 1000 } }],
  } as unknown as HookSet;
  const launcher = {
    run: async () => {
      stop.abort();
      return { hash: "b".repeat(64) };
    },
  } as unknown as OutsideLauncher;
  const results: JanitorResult[] = [];
  let error: unknown;
  try {
    await runJanitors(set, launcher, { event: "edit", session: "s", project: ".", files: ["a.txt"] }, { stateDir: ".", signal: stop.signal }, results);
  } catch (e) {
    error = e;
  }
  expect((error as Error).name).toBe("AbortError");
  expect(results.map((r) => [r.name, r.hash, r.ok])).toEqual([["fmt", "b".repeat(64), false]]);
});
