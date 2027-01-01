import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import type { DaemonConnection, SessionTracker } from "../src/runtime/mcp-serve/daemon.ts";
import { answerQuestion } from "../src/runtime/mcp-serve/session-tools.ts";
import { foldEvents } from "../src/runtime/mcp-serve/session-view.ts";
import { scripted } from "./scripted-provider.ts";
import { data, errorText, setupServe } from "./mcp-serve-harness.ts";

const final = (text: string) => ({ finalAnswer: text, stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 });

function eventPayloads(db: ReturnType<typeof import("../src/core/event-log.ts").openLog>, kind: string): Record<string, any>[] {
  return (db.query("SELECT payload FROM events WHERE kind = ? ORDER BY id").all(kind) as { payload: string }[]).map(
    (r) => JSON.parse(r.payload) as Record<string, any>,
  );
}

describe("mcp-serve questions", () => {
  test("answers a person-only approval as the program and logs its name", async () => {
    let provider: ReturnType<typeof scripted> | null = null;
    let outside = "";
    const h = await setupServe(() => {
      provider = scripted((turn) =>
        turn === 0
          ? {
              proposals: [{ tool: "read_file", args: { path: outside } }],
              stopReason: "continue",
              tokensIn: 1,
              tokensOut: 1,
            }
          : final("I read it"),
      );
      return provider;
    });
    try {
      outside = join(h.base, "outside.txt");
      writeFileSync(outside, "outside-text");
      const started = data(await h.value().call("start_run", { prompt: "read outside", projectRoot: h.root }));
      expect(started.state).toBe("needs_answer");
      const questions = started.questions as any[];
      expect(questions).toHaveLength(1);
      const q = questions[0];
      expect(q.kind === "tool" || q.kind === "amendment").toBe(true);
      expect(q.argHash).toMatch(/^[0-9a-f]{64}$/);
      expect(q.title).toContain("outside.txt");
      expect(q.text).toContain("outside.txt");
      expect(q.decisions).toContain("once");
      expect(q.decisions).toContain("deny");
      const sessionId = started.sessionId as string;

      expect(await errorText(h.value().call("answer", { sessionId, askId: q.askId, decision: "once" }))).toContain("argHash is required");
      expect(
        await errorText(h.value().call("answer", { sessionId, askId: q.askId, argHash: "0".repeat(64), decision: "once" })),
      ).toContain("argHash does not match");
      expect(
        await errorText(h.value().call("answer", { sessionId, askId: q.askId, argHash: q.argHash, decision: "always" })),
      ).toContain("not allowed");

      const accepted = data(
        await h.value().call("answer", { sessionId, askId: q.askId, argHash: q.argHash, decision: "once" }),
      );
      expect(accepted).toMatchObject({ sessionId, askId: q.askId, accepted: true });
      const done = data(await h.value().call("check_run", { sessionId }));
      expect(done).toMatchObject({ state: "finished", answer: "I read it" });

      const answered = eventPayloads(h.db, "approval.answered");
      expect(answered.length).toBeGreaterThan(0);
      expect(answered.at(-1)?.provenance).toMatchObject({ program: "prog", kind: "agent", human: true });
      expect(provider).not.toBeNull();
    } finally {
      await h.cleanup();
    }
  });

  test("ask_user shows options, takes an answer, and folds the run to finished", async () => {
    let provider: ReturnType<typeof scripted> | null = null;
    const h = await setupServe(() => {
      provider = scripted((turn) =>
        turn === 0
          ? {
              proposals: [{ tool: "ask_user", args: { question: "Which option?", options: ["A", "B"] } }],
              stopReason: "continue",
              tokensIn: 1,
              tokensOut: 1,
            }
          : final("picked B"),
      );
      return provider;
    });
    try {
      const started = data(await h.value().call("start_run", { prompt: "ask me", projectRoot: h.root }));
      expect(started.state).toBe("needs_answer");
      const q = (started.questions as any[])[0];
      expect(q).toMatchObject({ kind: "ask_user", title: "Which option?", options: ["A", "B"] });
      expect(q.decisions).toBeUndefined();
      const sessionId = started.sessionId as string;
      expect(await errorText(h.value().call("answer", { sessionId, askId: q.askId }))).toContain("answer is required");
      const res = data(await h.value().call("answer", { sessionId, askId: q.askId, answer: "B" }));
      expect(res).toMatchObject({ sessionId, askId: q.askId, accepted: true });
      const done = data(await h.value().call("check_run", { sessionId }));
      expect(done).toMatchObject({ state: "finished", answer: "picked B" });
      const bodies = (provider as any)?.requests?.map((r: any) => JSON.stringify(r.body)) ?? [];
      expect(bodies.some((b: string) => b.includes("B"))).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  test("answering a resolved question gives a readable error", async () => {
    const h = await setupServe(() =>
      scripted((turn) =>
        turn === 0
          ? {
              proposals: [{ tool: "ask_user", args: { question: "Pick?", options: ["A", "B"] } }],
              stopReason: "continue",
              tokensIn: 1,
              tokensOut: 1,
            }
          : final("done"),
      ),
    );
    try {
      const started = data(await h.value().call("start_run", { prompt: "ask", projectRoot: h.root }));
      const q = (started.questions as any[])[0];
      const sessionId = started.sessionId as string;
      await h.value().call("answer", { sessionId, askId: q.askId, answer: "A" });
      data(await h.value().call("check_run", { sessionId }));
      const again = await errorText(h.value().call("answer", { sessionId, askId: q.askId, answer: "B" }));
      expect(again).toMatch(/not open|not accepted|already|stale/i);
      const missing = await errorText(h.value().call("answer", { sessionId, askId: "p9999", decision: "once", argHash: "x" }));
      expect(missing).toMatch(/not open|not accepted|already|stale/i);
    } finally {
      await h.cleanup();
    }
  });

  test("answer waits for a late ask.resolved event to clear the question", async () => {
    async function runCase(ask: Record<string, unknown>, input: Record<string, unknown>, respondMethod: string): Promise<void> {
      const view = foldEvents([
        { type: "turn.started", turnId: "t1", mode: "build", model: "m" },
        { ...ask, type: "ask.opened", askId: "p1", turnId: "t1" } as any,
      ]);
      const tracker: SessionTracker = { sessionId: "s1", generation: 1, view, caughtUp: true, error: null, waiters: new Set(), version: 0 };
      let waits = 0;
      let replied = false;
      const connection = {
        async ensureSession() {
          return tracker;
        },
        async request(method: string) {
          if (method !== respondMethod) throw new Error(`unexpected method ${method}`);
          return { accepted: true };
        },
        async waitForEvent() {
          waits += 1;
          if (!replied) {
            replied = true;
            view.apply({ type: "ask.resolved", askId: "p1", decision: "approved", by: { clientId: "c1", kind: "human" } });
            tracker.version += 1;
          }
        },
        assertTrackerLive() {},
      } as unknown as DaemonConnection;
      const out = await answerQuestion(connection, { sessionId: "s1", askId: "p1", ...input } as any);
      expect(out.accepted).toBe(true);
      expect(waits).toBe(1);
      expect(view.question("p1")).toBeUndefined();
    }
    await runCase({ kind: "ask_user", title: "Pick?", choices: ["A", "B"] }, { answer: "A" }, "askUser.respond");
    await runCase({ kind: "tool", title: "Run echo", tool: "run_cmd", argHash: "hash-1" }, { argHash: "hash-1", decision: "once" }, "approvals.respond");
  });

  test("a question answered by the user meanwhile is seen as finished", async () => {
    const h = await setupServe(() =>
      scripted((turn) =>
        turn === 0
          ? {
              proposals: [{ tool: "ask_user", args: { question: "Pick?", options: ["A", "B"] } }],
              stopReason: "continue",
              tokensIn: 1,
              tokensOut: 1,
            }
          : final("human picked A"),
      ),
    );
    let human: Awaited<ReturnType<typeof connectLocal>> | null = null;
    try {
      const started = data(await h.value().call("start_run", { prompt: "ask", projectRoot: h.root }));
      const q = (started.questions as any[])[0];
      const sessionId = started.sessionId as string;
      human = await connectLocal({ stateDir: h.stateDir }, { name: "human-test", version: "0", kind: "human" });
      await human.request("askUser.respond", { sessionId, askId: q.askId, answer: "A" });
      const raced = await h.value().call("answer", { sessionId, askId: q.askId, answer: "B" });
      if (raced.isError) expect(raced.content?.[0]?.text ?? "").toMatch(/not open|not accepted|already|stale/i);
      const done = data(await h.value().call("check_run", { sessionId }));
      expect(done).toMatchObject({ state: "finished", answer: "human picked A" });
    } finally {
      await human?.close().catch(() => undefined);
      await h.cleanup();
    }
  });

  test("a fresh process sees the open question and can answer it", async () => {
    const h = await setupServe(() =>
      scripted((turn) =>
        turn === 0
          ? {
              proposals: [{ tool: "ask_user", args: { question: "Continue?", options: ["yes", "no"] } }],
              stopReason: "continue",
              tokensIn: 1,
              tokensOut: 1,
            }
          : final("carried on"),
      ),
    );
    try {
      const first = h.value();
      const started = data(await first.call("start_run", { prompt: "ask", projectRoot: h.root }));
      const sessionId = started.sessionId as string;
      const q = (started.questions as any[])[0];
      await first.client.close();
      await first.server.close();
      await first.connection.close();
      const second = await h.openInstance();
      const checked = data(await second.call("check_run", { sessionId, waitSeconds: 0 }));
      expect(checked.state).toBe("needs_answer");
      expect((checked.questions as any[])[0]).toMatchObject({ askId: q.askId, kind: "ask_user", options: ["yes", "no"] });
      const res = data(await second.call("answer", { sessionId, askId: q.askId, answer: "yes" }));
      expect(res.accepted).toBe(true);
      const done = data(await second.call("check_run", { sessionId }));
      expect(done).toMatchObject({ state: "finished", answer: "carried on" });
    } finally {
      await h.cleanup();
    }
  });
});
