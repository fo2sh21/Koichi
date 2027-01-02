import { afterAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readRun } from "../src/core/event-log.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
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

async function runStoppedJanitor(prefix: string) {
  const env = prepareHookEnv(prefix);
  const original = join(env.s.root, "a.txt");
  const paths = hookPaths(env, "fmt");
  let harness: DaemonHarness | undefined;
  let captured: string[] = [];
  try {
    setHookMode(paths, "halfway");
    addHooks(env, [{ name: "fmt", job: "janitor", body: janitorScript(paths), on: ["edit"] }]);
    const base = hookStepProvider([[{ write: { path: "a.txt", content: "hello\n" } }]], "demo", "act");
    const factory = (): Provider => {
      const p = base();
      return {
        ...p,
        send(req, signal) {
          captured.push(JSON.stringify(req));
          return p.send(req, signal);
        },
      };
    };
    harness = await startHarness(env, factory);
    const sid = await createSession(harness.rpc, env.s.root);
    const ended = harness.rpc.nextTurnEnd(sid, 12_000);
    await harness.rpc.request("prompt", { sessionId: sid, text: "write" });
    await waitHookMoment(paths);
    expect(readFileSync(original, "utf8")).toBe("cha");
    await harness.rpc.request("turn.interrupt", { sessionId: sid });
    await ended;
    const nextTurn = async (text: string): Promise<string> => {
      captured = [];
      const ended2 = harness!.rpc.nextTurnEnd(sid, 12_000);
      await harness!.rpc.request("prompt", { sessionId: sid, text });
      await ended2;
      return captured.join("\n");
    };
    const finish = async (): Promise<void> => {
      const h = harness;
      harness = undefined;
      if (h) {
        await h.daemon.close();
        h.db.close();
      }
      killPids([...readPids(env.paths.pidFile), ...readPids(env.paths.childPidFile), ...hookPids(paths)]);
      await waitAllDead(hookPids(paths), 2_000);
      env.restore();
    };
    return { nextTurn, finish };
  } catch (e) {
    if (harness) {
      await harness.daemon.close().catch(() => undefined);
      harness.db.close();
    }
    killPids([...readPids(env.paths.pidFile), ...readPids(env.paths.childPidFile), ...hookPids(paths)]);
    await waitAllDead(hookPids(paths), 2_000);
    env.restore();
    throw e;
  }
}

test("a stopped edit janitor's note starts the next turn once", async () => {
  const r = await runStoppedJanitor("f7-jan-note");
  try {
    const note = "An edit hook changed a.txt. Read it again before editing.";
    const next = await r.nextTurn("next");
    expect(next.split(note).length - 1).toBe(1);
    const after = await r.nextTurn("after");
    expect(after.split(note).length - 1).toBe(1);
  } finally {
    await r.finish();
  }
}, 30_000);

function failingAfterWrite(): Provider {
  let step = 0;
  const usage = { inputTokens: 1, outputTokens: 1 };
  return {
    id: "fake",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    send() {
      const cur = step++;
      return (async function* (): AsyncIterable<StreamEvent> {
        if (cur === 0) {
          yield { type: "tool_call", index: 0, id: "fake-write", name: "write_file", args: { path: "a.txt", content: "hello\n" } };
          yield { type: "usage", usage };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        if (cur === 1) {
          yield { type: "error", kind: "auth", message: "boom", fallbackEligible: false, attempts: 1 };
          return;
        }
        yield { type: "text", delta: "done" };
        yield { type: "usage", usage };
        yield { type: "finish", reason: "stop" };
      })();
    },
  };
}

test("a failed turn after the janitor ran still tells the next turn", async () => {
  const env = prepareHookEnv("f7-jan-fail");
  const paths = hookPaths(env, "fmt");
  let harness: DaemonHarness | undefined;
  let captured: string[] = [];
  try {
    const body = `const fs = require("node:fs");
const path = require("node:path");
let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  const ev = JSON.parse(raw);
  for (const f of ev.files) {
    const abs = path.join(ev.project, f);
    fs.writeFileSync(abs, "cha");
  }
});
`;
    addHooks(env, [{ name: "fmt", job: "janitor", body, on: ["edit"] }]);
    let made = 0;
    const factory = (): Provider => {
      if (made++ === 0) return failingAfterWrite();
      const ok = hookStepProvider([], "demo", "act")();
      return {
        ...ok,
        send(req, signal) {
          captured.push(JSON.stringify(req));
          return ok.send(req, signal);
        },
      };
    };
    harness = await startHarness(env, factory);
    const sid = await createSession(harness.rpc, env.s.root);
    const firstEnd = harness.rpc.nextTurnEnd(sid, 12_000);
    await harness.rpc.request("prompt", { sessionId: sid, text: "write" });
    await firstEnd;
    const runId = latestTurnRunId(harness.db, sid);
    expect(readRun(harness.db, runId).some((e) => e.kind === "hook.changed")).toBe(true);
    expect(readFileSync(join(env.s.root, "a.txt"), "utf8")).toBe("cha");
    const ended = harness.rpc.nextTurnEnd(sid, 12_000);
    await harness.rpc.request("prompt", { sessionId: sid, text: "next" });
    await ended;
    expect(captured.join("\n")).toContain("An edit hook changed a.txt. Read it again before editing.");
  } finally {
    if (harness) {
      await harness.daemon.close();
      harness.db.close();
    }
    killPids([...readPids(env.paths.pidFile), ...readPids(env.paths.childPidFile), ...hookPids(paths)]);
    await waitAllDead(hookPids(paths), 2_000);
    env.restore();
  }
}, 30_000);

test("changes by a settled janitor are told to the next turn", async () => {
  const env = prepareHookEnv("f7-jan-settle");
  const paths = hookPaths(env, "fmt");
  let harness: DaemonHarness | undefined;
  let captured: string[] = [];
  try {
    const body = `const fs = require("node:fs");
const path = require("node:path");
let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  const ev = JSON.parse(raw);
  if (ev.event !== "settled") return;
  fs.writeFileSync(path.join(ev.project, "settled.txt"), "formatted\\n");
});
`;
    addHooks(env, [{ name: "fmt", job: "janitor", body, on: ["settled"] }]);
    const factory = (): Provider => {
      const p = hookStepProvider([], "demo", "act")();
      return {
        ...p,
        send(req, signal) {
          captured.push(JSON.stringify(req));
          return p.send(req, signal);
        },
      };
    };
    harness = await startHarness(env, factory);
    const sid = await createSession(harness.rpc, env.s.root);
    const ended = harness.rpc.nextTurnEnd(sid, 12_000);
    await harness.rpc.request("prompt", { sessionId: sid, text: "first" });
    await ended;
    const runId = latestTurnRunId(harness.db, sid);
    const deadline = Date.now() + 8_000;
    while (!readRun(harness.db, runId).some((e) => e.kind === "hook.changed") && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    expect(existsSync(join(env.s.root, "settled.txt"))).toBe(true);
    captured = [];
    const ended2 = harness.rpc.nextTurnEnd(sid, 12_000);
    await harness.rpc.request("prompt", { sessionId: sid, text: "next" });
    await ended2;
    expect(captured.join("\n")).toContain("An edit hook changed settled.txt. Read it again before editing.");
  } finally {
    if (harness) {
      await harness.daemon.close();
      harness.db.close();
    }
    killPids([...readPids(env.paths.pidFile), ...readPids(env.paths.childPidFile), ...hookPids(paths)]);
    await waitAllDead(hookPids(paths), 2_000);
    env.restore();
  }
}, 30_000);
