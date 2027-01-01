import { afterEach, describe, expect, test } from "bun:test";
import { connectLocal } from "../src/client/index.ts";
import { interruptTurn, type SessionDeps } from "../src/daemon/sessions/turns.ts";
import type { ActiveTurn, SessionRecord } from "../src/daemon/sessions/store.ts";
import type { Provider } from "../src/providers/types.ts";
import { data, setupServe } from "./mcp-serve-harness.ts";
import { scripted } from "./scripted-provider.ts";

const final = (text: string) => ({ finalAnswer: text, stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 });
const savedKey = process.env.OPENCODE_GO_API_KEY;
afterEach(() => {
  if (savedKey === undefined) delete process.env.OPENCODE_GO_API_KEY;
  else process.env["OPENCODE_GO_API_KEY"] = savedKey;
});

function rows(db: ReturnType<typeof import("../src/core/event-log.ts").openLog>, kinds: string[]): { kind: string; actor: string; payload: Record<string, any> }[] {
  const marks = kinds.map(() => "?").join(", ");
  return (db.query(`SELECT kind, actor, payload FROM events WHERE kind IN (${marks}) ORDER BY id`).all(...kinds) as { kind: string; actor: string; payload: string }[]).map((r) => ({
    kind: r.kind,
    actor: r.actor,
    payload: JSON.parse(r.payload) as Record<string, any>,
  }));
}

async function waitUntil(what: string, check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("connected program session records", () => {
  test("mode and model changes name the program", async () => {
    process.env["OPENCODE_GO_API_KEY"] = ["test", "key"].join("-");
    const h = await setupServe(() => scripted([final("ok")]));
    try {
      const started = data(await h.value().call("start_run", { prompt: "hi", projectRoot: h.root }));
      const sessionId = started.sessionId as string;
      data(await h.value().call("settings", { action: "sessions.setMode", sessionId, mode: "plan" }));
      data(await h.value().call("settings", { action: "sessions.setModel", sessionId, model: "opencode-go/deepseek-v4.1-flash" }));
      const modeRows = rows(h.db, ["session.mode_changed"]).filter((r) => r.payload.mode === "plan");
      expect(modeRows.at(-1)).toMatchObject({ actor: "user", payload: { mode: "plan", program: "prog" } });
      const modelRows = rows(h.db, ["session.model_changed"]).filter((r) => r.payload.model === "opencode-go/deepseek-v4.1-flash");
      expect(modelRows.at(-1)).toMatchObject({ actor: "user", payload: { program: "prog" } });
    } finally {
      await h.cleanup();
    }
  });

  test("mode change by a local person has no program", async () => {
    const h = await setupServe(() => scripted([final("ok")]));
    try {
      const started = data(await h.value().call("start_run", { prompt: "hi", projectRoot: h.root }));
      const sessionId = started.sessionId as string;
      const local = await connectLocal({ stateDir: h.stateDir }, { name: "test", version: "0", kind: "human" });
      try {
        await local.request("sessions.setMode", { sessionId, mode: "build" });
      } finally {
        await local.close();
      }
      const modeRows = rows(h.db, ["session.mode_changed"]).filter((r) => r.payload.mode === "build");
      expect(modeRows.at(-1)?.payload).not.toHaveProperty("program");
    } finally {
      await h.cleanup();
    }
  });

  test("stopping a running turn names the program on run and turn records", async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hanging: Provider = {
      id: "gate",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
      async *send() {
        await gate;
        yield { type: "text", delta: "late" } as const;
        yield { type: "finish", reason: "stop" } as const;
      },
    };
    const h = await setupServe(() => hanging);
    try {
      const started = data(await h.value().call("start_run", { prompt: "hi", projectRoot: h.root, waitSeconds: 0 }));
      const sessionId = started.sessionId as string;
      const stopped = data(await h.value().call("stop_run", { sessionId }));
      expect(stopped.stopped).toBe(true);
      release();
      await waitUntil("stopped turn to settle", () => h.daemon.sessions.get(sessionId)?.turn === null);
      const records = rows(h.db, ["run.interrupted", "session.turn_ended"]).filter((r) => r.payload.reason !== "daemon_restart");
      const interrupted = records.find((r) => r.kind === "run.interrupted");
      const ended = records.find((r) => r.kind === "session.turn_ended" && r.payload.status === "interrupted");
      expect(interrupted?.payload.program).toBe("prog");
      expect(ended?.payload.program).toBe("prog");
    } finally {
      release();
      await h.cleanup();
    }
  });

  test("stopping a paused turn waiting on a question names the program", async () => {
    const h = await setupServe(() =>
      scripted((turn) =>
        turn === 0
          ? { proposals: [{ tool: "ask_user", args: { question: "Pause?", options: ["yes", "no"] } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
          : final("later"),
      ),
    );
    try {
      const started = data(await h.value().call("start_run", { prompt: "ask", projectRoot: h.root }));
      expect(started.state).toBe("needs_answer");
      const sessionId = started.sessionId as string;
      data(await h.value().call("stop_run", { sessionId }));
      const records = rows(h.db, ["run.interrupted", "session.turn_ended"]);
      expect(records.find((r) => r.kind === "run.interrupted")?.payload).toMatchObject({ reason: "interrupted", program: "prog" });
      expect(records.find((r) => r.kind === "session.turn_ended" && r.payload.status === "interrupted")?.payload).toMatchObject({ program: "prog" });
    } finally {
      await h.cleanup();
    }
  });

  test("a stop by a local person has no program on the records", async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hanging: Provider = {
      id: "gate",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
      async *send() {
        await gate;
        yield { type: "text", delta: "late" } as const;
        yield { type: "finish", reason: "stop" } as const;
      },
    };
    const h = await setupServe(() => hanging);
    try {
      const started = data(await h.value().call("start_run", { prompt: "hi", projectRoot: h.root, waitSeconds: 0 }));
      const sessionId = started.sessionId as string;
      const local = await connectLocal({ stateDir: h.stateDir }, { name: "test", version: "0", kind: "human" });
      try {
        await local.request("turn.interrupt", { sessionId });
      } finally {
        await local.close();
      }
      release();
      await waitUntil("stopped turn to settle", () => h.daemon.sessions.get(sessionId)?.turn === null);
      const records = rows(h.db, ["run.interrupted", "session.turn_ended"]).filter((r) => r.payload.reason !== "daemon_restart");
      expect(records.find((r) => r.kind === "run.interrupted")?.payload).not.toHaveProperty("program");
      expect(records.find((r) => r.kind === "session.turn_ended" && r.payload.status === "interrupted")?.payload).not.toHaveProperty("program");
    } finally {
      release();
      await h.cleanup();
    }
  }, 15000);

  test("a later stop does not overwrite who stopped first", () => {
    const make = () => {
      const turn: ActiveTurn = {
        runId: "r1",
        controller: new AbortController(),
        phase: "running",
        pendingAsk: null,
        execBase: {} as ActiveTurn["execBase"],
        settled: Promise.resolve(),
      };
      const session = { sessionId: "s1", turn } as unknown as SessionRecord;
      const deps = { sessions: { get: (id: string) => (id === "s1" ? session : null) } } as unknown as SessionDeps;
      return { turn, deps };
    };
    const byProgramFirst = make();
    interruptTurn(byProgramFirst.deps, "s1", "prog");
    expect(byProgramFirst.turn.stoppedByProgram).toBe("prog");
    interruptTurn(byProgramFirst.deps, "s1");
    expect(byProgramFirst.turn.stoppedByProgram).toBe("prog");

    const byPersonFirst = make();
    interruptTurn(byPersonFirst.deps, "s1");
    interruptTurn(byPersonFirst.deps, "s1", "prog");
    expect(byPersonFirst.turn.stoppedByProgram).toBeUndefined();
  });

  test("rename and delete by the program carry its name", async () => {
    const h = await setupServe(() => scripted([final("ok")]));
    try {
      const started = data(await h.value().call("start_run", { prompt: "hi", projectRoot: h.root }));
      const sessionId = started.sessionId as string;
      const client = await h.value().connection.ensureClient();
      await client.request("sessions.rename", { sessionId, title: "renamed by program" });
      await client.request("sessions.delete", { sessionId });
      const renamed = rows(h.db, ["session.renamed"]).filter((r) => r.payload.title === "renamed by program");
      expect(renamed.at(-1)).toMatchObject({ actor: "user", payload: { title: "renamed by program", program: "prog" } });
      expect(rows(h.db, ["session.deleted"]).at(-1)).toMatchObject({ actor: "user", payload: { program: "prog" } });
    } finally {
      await h.cleanup();
    }
  });
});
