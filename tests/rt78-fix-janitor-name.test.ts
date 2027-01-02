import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readRun } from "../src/core/event-log.ts";
import { parseHookChangedEvent } from "../src/core/store/hook-changes.ts";
import {
  addHooks,
  cleanup,
  createSession,
  hookPaths,
  hookPids,
  hookStepProvider,
  janitorScript,
  killPids,
  latestTurnRunId,
  prepareHookEnv,
  readPids,
  setHookMode,
  startHarness,
  waitAllDead,
  waitHookMoment,
  type DaemonHarness,
} from "./torture/hook-kill-fixtures.ts";

afterAll(cleanup);

test("daemon close during a janitor records the change under the hook's name", async () => {
  const env = prepareHookEnv("fail-jan-close");
  const paths = hookPaths(env, "fmt");
  let harness: DaemonHarness | undefined;
  try {
    setHookMode(paths, "halfway");
    addHooks(env, [{ name: "fmt", job: "janitor", body: janitorScript(paths), on: ["edit"] }]);
    harness = await startHarness(
      env,
      hookStepProvider([[{ write: { path: "a.txt", content: "hello\n" } }]], "demo", "act"),
    );
    const sid = await createSession(harness.rpc, env.s.root);
    await harness.rpc.request("prompt", { sessionId: sid, text: "write" });
    await waitHookMoment(paths);
    expect(readFileSync(join(env.s.root, "a.txt"), "utf8")).toBe("cha");
    harness.rpc.close();
    await harness.daemon.close();
    const runId = latestTurnRunId(harness.db, sid);
    const changed = readRun(harness.db, runId).filter((e) => e.kind === "hook.changed");
    const parsed = parseHookChangedEvent(changed[0]!, { stateDir: env.s.stateDir });
    expect(parsed?.hook).toBe("fmt");
    expect(parsed?.hash).not.toBe("0".repeat(64));
  } finally {
    if (harness) {
      harness.db.close();
    }
    killPids([
      ...readPids(env.paths.pidFile),
      ...readPids(env.paths.childPidFile),
      ...hookPids(paths),
    ]);
    await waitAllDead(hookPids(paths), 2_000);
    env.restore();
  }
}, 15_000);

test("daemon close during a later janitor lists every started hook", async () => {
  const env = prepareHookEnv("fail-jan-close-many");
  const first = hookPaths(env, "fmt");
  const second = hookPaths(env, "lint");
  let harness: DaemonHarness | undefined;
  try {
    setHookMode(first, "normal");
    setHookMode(second, "halfway");
    addHooks(env, [
      { name: "fmt", job: "janitor", body: janitorScript(first), on: ["edit"] },
      { name: "lint", job: "janitor", body: janitorScript(second), on: ["edit"] },
    ]);
    harness = await startHarness(
      env,
      hookStepProvider([[{ write: { path: "a.txt", content: "hello\n" } }]], "demo", "act"),
    );
    const sid = await createSession(harness.rpc, env.s.root);
    await harness.rpc.request("prompt", { sessionId: sid, text: "write" });
    await waitHookMoment(first);
    await waitHookMoment(second);
    expect(readFileSync(join(env.s.root, "a.txt"), "utf8")).toBe("cha");
    harness.rpc.close();
    await harness.daemon.close();
    const runId = latestTurnRunId(harness.db, sid);
    const changed = readRun(harness.db, runId).filter((e) => e.kind === "hook.changed");
    const parsed = parseHookChangedEvent(changed[0]!, { stateDir: env.s.stateDir });
    expect(parsed?.hooks?.map((h) => h.hook)).toEqual(["fmt", "lint"]);
    for (const runner of parsed?.hooks ?? []) expect(runner.hash).not.toBe("0".repeat(64));
  } finally {
    if (harness) {
      harness.db.close();
    }
    killPids([
      ...readPids(env.paths.pidFile),
      ...readPids(env.paths.childPidFile),
      ...hookPids(first),
      ...hookPids(second),
    ]);
    await waitAllDead([...hookPids(first), ...hookPids(second)], 2_000);
    env.restore();
  }
}, 15_000);
