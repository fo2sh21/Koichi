import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { acquireWorkspaceLease, releaseWorkspaceLease } from "../src/core/lease.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { createDispatcher, type DispatcherOptions } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore, type SessionRecord } from "../src/daemon/sessions/store.ts";
import { runStatus, stopAllTurns } from "../src/daemon/sessions/turns.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const ctx: ConnectionContext = { connectionId: "c", closed: false, client: null, channel: "pipe", bufferedBytes: () => 0, sendNotification() {}, close() {} };
const prevConfig = process.env.KOICHI_USER_CONFIG;
type Reply = Parameters<typeof stubTurn>[0];

function setup() {
  const base = mkdtempSync(join(tmpdir(), "paused-no-ask-"));
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  writeFileSync(join(root, "note.txt"), "hello");
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions });
  const seen: string[] = [];
  const s = { reply: (): Reply => ({ text: "finished" }) };
  const provider = createStubProvider((req) => {
    seen.push(JSON.stringify(req.body));
    return stubTurn(s.reply());
  });
  const dispatcher = createDispatcher({ sessions, fanout, daemonVersion: "0.0.0-test", capabilities: [], db, stateDir, catalog: defaultCatalog(), providerFactory: () => provider } as DispatcherOptions);
  const rec = sessions.create({ projectRoot: root, mode: "build" });
  const call = (method: string, params: object) => dispatcher.handle(method, { sessionId: rec.sessionId, ...params }, ctx) as Promise<Record<string, unknown>>;
  const settle = async () => { while (rec.turn && rec.turn.phase !== "waiting") await rec.turn.settled; };
  const payloads = (id: string, kind: string) => readRun(db, id).filter((e) => e.kind === kind).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
  const hold = () => {
    startRun(db, "holder");
    const lease = acquireWorkspaceLease(db, "holder", [root], { stateDir });
    return () => releaseWorkspaceLease(db, "holder", lease);
  };
  return { base, root, db, sessions, seen, s, rec: rec as SessionRecord, call, settle, payloads, hold };
}

let h: ReturnType<typeof setup>;
beforeEach(() => { h = setup(); });
afterEach(() => {
  h.db.close();
  rmSync(h.base, { recursive: true, force: true });
  if (prevConfig === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = prevConfig;
});

const circling = (): Reply => ({ text: "again", calls: [{ id: "r", name: "read_file", args: { path: "note.txt" } }] });
const asking = (): Reply => ({ text: "asking", calls: [{ id: "q", name: "ask_user", args: { question: "Pick?", options: ["A", "B"], why: "testing" } }] });

async function runInCircles(): Promise<string> {
  h.s.reply = circling;
  const { turnId } = await h.call("prompt", { text: "Look at the note" });
  await h.settle();
  h.s.reply = () => ({ text: "finished" });
  return String(turnId);
}

describe("a run that paused without a question", () => {
  test("is ended, says why, and the next message carries its work on", async () => {
    const old = await runInCircles();
    expect(h.payloads(old, "run.paused")).toHaveLength(1);
    expect(h.rec.turn).toBeNull();
    expect(runStatus(h.db, old)).toBe("interrupted");
    expect(h.payloads(old, "run.interrupted")).toEqual([{ reason: "paused", subReason: h.payloads(old, "run.paused")[0]!.reason, detail: "send a message to carry on" }]);
    const next = await h.call("prompt", { text: "Try another way" });
    await h.settle();
    expect(next.disposition).toBe("started");
    expect(runStatus(h.db, String(next.turnId))).not.toBe("paused");
    expect(h.payloads(String(next.turnId), "session.handover")[0]).toMatchObject({ fromRunId: old });
    expect(h.seen.at(-1)).toContain("Look at the note");
    expect(h.seen.at(-1)).toContain("Try another way");
  });

  test("a steer starts the work again", async () => {
    await runInCircles();
    await h.call("turn.steer", { text: "Steer elsewhere" });
    await h.settle();
    expect(h.rec.steerQueue).toEqual([]);
    expect(h.seen.at(-1)).toContain("Steer elsewhere");
  });

  test("a message queued during the run starts nothing by itself and goes along with the next one", async () => {
    h.s.reply = () => {
      if (h.rec.steerQueue.length === 0) h.rec.steerQueue.push({ text: "Queued earlier", origin: "human" });
      return circling();
    };
    await h.call("prompt", { text: "Look at the note" });
    await h.settle();
    expect(h.rec.turn).toBeNull();
    expect(h.payloads(h.rec.sessionId, "session.turn_started")).toHaveLength(1);
    h.s.reply = () => ({ text: "finished" });
    await h.call("prompt", { text: "Go on" });
    await h.settle();
    expect(h.seen.at(-1)).toContain("Queued earlier");
  });

  test("a file save refused by a busy project says so and leaves the session free", async () => {
    const release = h.hold();
    await expect(h.call("files.write", { path: "new.txt", content: "x" })).rejects.toThrow("write not done: awaiting-lease");
    expect(h.rec.turn).toBeNull();
    release();
    await h.call("files.write", { path: "new.txt", content: "x" });
    expect(existsSync(join(h.root, "new.txt"))).toBe(true);
  });
});

describe("a run that asked a question", () => {
  const ask = async () => {
    h.s.reply = asking;
    const { turnId } = await h.call("prompt", { text: "Ask me" });
    await h.settle();
    h.s.reply = () => ({ text: "finished" });
    return String(turnId);
  };

  test("still waits for the answer", async () => {
    const run = await ask();
    expect(h.rec.turn?.pendingAsk?.kind).toBe("ask_user");
    await expect(h.call("prompt", { text: "Hello" })).rejects.toThrow("is running");
    expect(runStatus(h.db, run)).toBe("paused");
  });

  test("is ended when the answer could not be used, so the session is not stuck on it", async () => {
    const run = await ask();
    const release = h.hold();
    await h.call("askUser.respond", { askId: h.rec.turn!.pendingAsk!.askId, answer: "A" });
    await h.settle();
    expect(h.rec.turn).toBeNull();
    expect(h.payloads(run, "run.interrupted")[0]).toMatchObject({ reason: "paused", subReason: "awaiting-lease" });
    release();
    await h.call("prompt", { text: "Use A" });
    await h.settle();
    expect(h.seen.at(-1)).toContain("Use A");
  });

  const stampAsk = async () => {
    const command = `powershell -NoProfile -c "Set-Content -LiteralPath 'ran.txt' -Value ran -NoNewline"`;
    let first = true;
    h.s.reply = () => {
      if (first) {
        first = false;
        return { text: "reading", calls: [{ id: "r", name: "read_file", args: { path: "note.txt" } }] };
      }
      return { text: "running", calls: [{ id: "x", name: "run_cmd", args: { command } }] };
    };
    const { turnId } = await h.call("prompt", { text: "Run it" });
    await h.settle();
    h.s.reply = () => ({ text: "finished" });
    const pend = h.rec.turn!.pendingAsk!;
    return { run: String(turnId), askId: pend.askId, argHash: pend.argHash };
  };

  test("is ended once, not retried forever, when a yes for the session meets a busy project", async () => {
    const { run, askId, argHash } = await stampAsk();
    const release = h.hold();
    await h.call("approvals.respond", { askId, argHash, decision: "session" });
    await h.settle();
    release();
    expect(h.rec.turn).toBeNull();
    expect(h.payloads(run, "approval.answered")).toHaveLength(1);
    expect(h.payloads(run, "run.interrupted")[0]).toMatchObject({ subReason: "awaiting-lease" });
    expect(existsSync(join(h.root, "ran.txt"))).toBe(false);
  });

  test("is ended without running the call when files changed before the yes", async () => {
    const { run, askId, argHash } = await stampAsk();
    writeFileSync(join(h.root, "note.txt"), "changed by someone else");
    await h.call("approvals.respond", { askId, argHash, decision: "once" });
    await h.settle();
    expect(h.rec.turn).toBeNull();
    expect(h.payloads(run, "run.interrupted")[0]).toMatchObject({ subReason: "files-changed" });
    expect(existsSync(join(h.root, "ran.txt"))).toBe(false);
    expect((await h.call("prompt", { text: "Go on" })).disposition).toBe("started");
    await h.settle();
  });

  const waitForProject = async () => {
    const run = await ask();
    const release = h.hold();
    const turn = h.rec.turn!;
    turn.execBase.smart = true;
    turn.execBase.permissions = { ...turn.execBase.permissions!, fewerStops: true };
    await h.call("askUser.respond", { askId: turn.pendingAsk!.askId, answer: "A" });
    expect(turn.phase).toBe("resuming");
    return { run, release, turn };
  };

  test("stays open when the daemon stops while the answer waits for the project", async () => {
    const { run, release, turn } = await waitForProject();
    await stopAllTurns(h.sessions, 5000);
    release();
    expect(turn.phase).toBe("waiting");
    expect(runStatus(h.db, run)).toBe("paused");
  });

  test("is ended as cancelled when the person cancels while the answer waits for the project", async () => {
    const { run, release, turn } = await waitForProject();
    await h.call("turn.interrupt", {});
    await turn.settled;
    release();
    expect(h.rec.turn).toBeNull();
    expect(h.payloads(run, "run.interrupted")).toEqual([{ reason: "interrupted" }]);
  });
});
