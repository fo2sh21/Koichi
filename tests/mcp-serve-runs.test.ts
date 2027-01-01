import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readDaemonEndpoint } from "../src/daemon/endpoint.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { Provider } from "../src/providers/types.ts";
import { runDisconnectCommand } from "../src/runtime/connect-cmd.ts";
import { scripted } from "./scripted-provider.ts";
import { data, errorText, setupServe } from "./mcp-serve-harness.ts";

const final = (text: string) => ({ finalAnswer: text, stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 });

function hangingProvider(): Provider {
  return {
    id: "hang",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    async *send(_req, signal) {
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      yield { type: "error", kind: "aborted", message: "aborted", fallbackEligible: false, attempts: 1 } as const;
    },
  };
}

describe("mcp-serve run control", () => {
  test("a succeeded turn has an answer and no reason", async () => {
    const provider = scripted([final("whole answer")]);
    const h = await setupServe(() => provider);
    try {
      const started = data(await h.value().call("start_run", { prompt: "hi", projectRoot: h.root }));
      expect(started).toMatchObject({ state: "finished", answer: "whole answer" });
      expect("reason" in started).toBe(false);
      const checked = data(await h.value().call("check_run", { sessionId: started.sessionId, waitSeconds: 0 }));
      expect(checked).toMatchObject({ state: "finished", answer: "whole answer" });
      expect("reason" in checked).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  test("follow-up after finish starts a new turn", async () => {
    const provider = scripted([final("first answer"), final("second answer")]);
    const h = await setupServe(() => provider);
    try {
      const started = data(await h.value().call("start_run", { prompt: "one", projectRoot: h.root }));
      expect(started).toMatchObject({ state: "finished", answer: "first answer" });
      const sessionId = started.sessionId as string;
      const again = data(await h.value().call("send_message", { sessionId, text: "two" }));
      expect(again).toMatchObject({ state: "finished", answer: "second answer", steered: false });
      const read = data(await h.value().call("read_session", { sessionId }));
      const texts = (read.messages as any[]).map((m) => m.text).join("\n");
      expect(texts).toContain("first answer");
      expect(texts).toContain("second answer");
    } finally {
      await h.cleanup();
    }
  });

  test("stop on a waiting question, then follow-up after stop", async () => {
    const provider = scripted((turn) =>
      turn === 0
        ? {
            proposals: [{ tool: "ask_user", args: { question: "Pause?", options: ["yes", "no"] } }],
            stopReason: "continue",
            tokensIn: 1,
            tokensOut: 1,
          }
        : final("after stop"),
    );
    const h = await setupServe(() => provider);
    try {
      const started = data(await h.value().call("start_run", { prompt: "ask", projectRoot: h.root }));
      expect(started.state).toBe("needs_answer");
      const sessionId = started.sessionId as string;
      const stopped = data(await h.value().call("stop_run", { sessionId }));
      expect(stopped).toEqual({ sessionId, stopped: true });
      const checked = data(await h.value().call("check_run", { sessionId, waitSeconds: 0 }));
      expect(checked.state).toBe("stopped");
      const next = data(await h.value().call("send_message", { sessionId, text: "go on" }));
      expect(next).toMatchObject({ state: "finished", answer: "after stop" });
    } finally {
      await h.cleanup();
    }
  });

  test("wait runs out while the turn is still running, then stop and follow-up", async () => {
    let made = 0;
    const h = await setupServe(() => {
      made += 1;
      return made === 1 ? hangingProvider() : scripted([final("after running stop")]);
    });
    try {
      const started = data(await h.value().call("start_run", { prompt: "wait", projectRoot: h.root, waitSeconds: 0.05 }));
      expect(started.state).toBe("running");
      expect(started.answer).toBeUndefined();
      const sessionId = started.sessionId as string;
      const stopped = data(await h.value().call("stop_run", { sessionId }));
      expect(stopped.stopped).toBe(true);
      const checked = data(await h.value().call("check_run", { sessionId, waitSeconds: 0 }));
      expect(checked.state).toBe("stopped");
      const next = data(await h.value().call("send_message", { sessionId, text: "continue" }));
      expect(next).toMatchObject({ state: "finished", answer: "after running stop" });
    } finally {
      await h.cleanup();
    }
  });

  test("send_message steers a running turn and says so", async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const seen: string[] = [];
    const provider: Provider = {
      id: "gate",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
      async *send(req) {
        calls += 1;
        seen.push(JSON.stringify(req.body));
        if (calls === 1) {
          await gate;
          yield { type: "text", delta: "first turn" } as const;
        } else {
          yield { type: "text", delta: "steered turn" } as const;
        }
        yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } } as const;
        yield { type: "finish", reason: "stop" } as const;
      },
    };
    const h = await setupServe(() => provider);
    try {
      const started = data(await h.value().call("start_run", { prompt: "start", projectRoot: h.root, waitSeconds: 0 }));
      expect(started.state).toBe("running");
      const sessionId = started.sessionId as string;
      const deadline = Date.now() + 3000;
      let state = "idle";
      while (Date.now() < deadline) {
        const checked = data(await h.value().call("check_run", { sessionId, waitSeconds: 0 }));
        state = checked.state as string;
        if (state === "running") break;
      }
      expect(state).toBe("running");
      const steered = data(await h.value().call("send_message", { sessionId, text: "change direction", waitSeconds: 0 }));
      expect(steered).toMatchObject({ state: "running", steered: true });
      release();
      let answer = "";
      const doneDeadline = Date.now() + 5000;
      while (Date.now() < doneDeadline) {
        const checked = data(await h.value().call("check_run", { sessionId, waitSeconds: 0 }));
        if (checked.state === "finished") {
          answer = String(checked.answer);
          break;
        }
      }
      expect(answer).toBe("steered turn");
      expect(seen.length).toBeGreaterThanOrEqual(2);
      expect(seen.at(-1)).toContain("change direction");
    } finally {
      await h.cleanup();
    }
  });

  test("a stopped turn reports its reason and no checks", async () => {
    const provider: Provider = {
      id: "fail",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
      async *send() {
        yield { type: "error", kind: "spend_limit", message: "Spend limit reached", fallbackEligible: false, attempts: 1 } as const;
      },
    };
    const h = await setupServe(() => provider);
    try {
      const started = data(await h.value().call("start_run", { prompt: "hi", projectRoot: h.root }));
      expect(started.state).toBe("stopped");
      expect(started.checks).toBeUndefined();
      expect(started.reason).toBe("paused (spend_limit): Spend limit reached; send a message to carry on");
      const checked = data(await h.value().call("check_run", { sessionId: started.sessionId, waitSeconds: 0 }));
      expect(checked).toMatchObject({ state: "stopped", reason: started.reason });
    } finally {
      await h.cleanup();
    }
  });

  test("a running turn with a held action waits, then needs an answer, then runs the held call", async () => {
    let outside = "";
    let agentCalls = 0;
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider: Provider = {
      id: "smart-gate",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
      async *send(req) {
        const body = JSON.stringify(req.body ?? {});
        if (body.includes("You review one proposed tool call")) {
          for (const e of stubTurn({ text: JSON.stringify({ verdict: "hold", reason: "needs a person" }), usage: { inputTokens: 1, outputTokens: 1 } })) yield e;
          return;
        }
        agentCalls += 1;
        if (agentCalls === 1) {
          for (const e of stubTurn({
            calls: [{ id: "c1", name: "write_file", args: { path: outside, content: "held-outside" } }],
            usage: { inputTokens: 1, outputTokens: 1 },
          })) yield e;
          return;
        }
        await gate;
        for (const e of stubTurn({ text: "finished smart turn", usage: { inputTokens: 1, outputTokens: 1 } })) yield e;
      },
    };
    const h = await setupServe(() => provider);
    try {
      outside = join(h.base, "held-outside.txt");
      const started = data(await h.value().call("start_run", { prompt: "write outside", projectRoot: h.root, mode: "smart", waitSeconds: 0 }));
      const sessionId = started.sessionId as string;
      let held: any[] = [];
      let state = "";
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const checked = data(await h.value().call("check_run", { sessionId, waitSeconds: 0.05 }));
        state = checked.state as string;
        held = (checked.held as any[]) ?? [];
        if (state === "running" && held.length === 1) break;
      }
      expect(state).toBe("running");
      expect(held).toHaveLength(1);
      expect(held[0].state).toBe("waiting");
      expect(typeof held[0].detail).toBe("string");
      expect(held[0].detail.length).toBeGreaterThan(0);
      const began = Date.now();
      const waited = data(await h.value().call("check_run", { sessionId, waitSeconds: 0.25 }));
      expect(Date.now() - began).toBeGreaterThanOrEqual(200);
      expect(waited.state).toBe("running");
      expect((waited.held as any[])[0].state).toBe("waiting");
      expect(
        await errorText(h.value().call("answer_held", { sessionId, heldId: "h999999", argHash: held[0].argHash, decision: "yes" })),
      ).toContain("not waiting");
      release();
      const afterTurn = data(await h.value().call("check_run", { sessionId, waitSeconds: 5 }));
      expect(afterTurn.state).toBe("needs_answer");
      const waiting = (afterTurn.held as any[])[0];
      expect(waiting).toMatchObject({ heldId: held[0].heldId, state: "waiting" });
      expect(existsSync(outside)).toBe(false);
      const answered = data(await h.value().call("answer_held", { sessionId, heldId: waiting.heldId, argHash: waiting.argHash, decision: "yes" }));
      expect(answered).toMatchObject({ sessionId, heldId: waiting.heldId, accepted: true });
      const done = data(await h.value().call("check_run", { sessionId, waitSeconds: 5 }));
      expect(done.state).toBe("finished");
      expect(done.held).toBeUndefined();
      expect(readFileSync(outside, "utf8")).toBe("held-outside");
    } finally {
      await h.cleanup();
    }
  });

  test("a disconnected program gets a readable tool error", async () => {
    const h = await setupServe(() => scripted([final("ok")]));
    try {
      const started = data(await h.value().call("start_run", { prompt: "hi", projectRoot: h.root }));
      const sessionId = started.sessionId as string;
      const disconnected = await runDisconnectCommand(["prog"], { stateDir: h.stateDir, io: { stdout: () => {}, stderr: () => {} } });
      expect(disconnected.exitCode).toBe(0);
      const text = await errorText(h.value().call("check_run", { sessionId, waitSeconds: 0 }));
      expect(text).toMatch(/cannot connect|authentication|revoked|disconnected|connection to the daemon/i);
    } finally {
      await h.cleanup();
    }
  });

  test("an idle-exit daemon stays alive after mcp-serve closes while a turn works or waits", async () => {
    async function checkAlive(waitMs: number, h: Awaited<ReturnType<typeof setupServe>>): Promise<void> {
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        expect(readDaemonEndpoint(h.stateDir)).not.toBeNull();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    const waiting = await setupServe(
      () =>
        scripted((turn) =>
          turn === 0
            ? {
                proposals: [{ tool: "ask_user", args: { question: "Pause?", options: ["yes", "no"] } }],
                stopReason: "continue",
                tokensIn: 1,
                tokensOut: 1,
              }
            : final("after"),
        ),
      { idleExitMs: 40 },
    );
    try {
      const started = data(await waiting.value().call("start_run", { prompt: "ask", projectRoot: waiting.root }));
      expect(started.state).toBe("needs_answer");
      const inst = waiting.value();
      await inst.client.close();
      await inst.server.close();
      await inst.connection.close();
      await checkAlive(220, waiting);
    } finally {
      await waiting.cleanup();
    }
    const working = await setupServe(() => hangingProvider(), { idleExitMs: 40 });
    try {
      const started = data(
        await working.value().call("start_run", { prompt: "work", projectRoot: working.root, waitSeconds: 0 }),
      );
      expect(started.state).toBe("running");
      const inst = working.value();
      await inst.client.close();
      await inst.server.close();
      await inst.connection.close();
      await checkAlive(220, working);
    } finally {
      await working.cleanup();
    }
  });

  test("a smart-mode held call is listed by check_run and answered with answer_held", async () => {
    let outside = "";
    let agentCalls = 0;
    const h = await setupServe(() =>
      createStubProvider((req) => {
        const body = JSON.stringify(req.body ?? {});
        if (body.includes("You review one proposed tool call")) {
          return stubTurn({ text: JSON.stringify({ verdict: "hold", reason: "needs a person" }), usage: { inputTokens: 1, outputTokens: 1 } });
        }
        agentCalls += 1;
        if (agentCalls === 1) {
          return stubTurn({
            calls: [{ id: "c1", name: "write_file", args: { path: outside, content: "held-outside" } }],
            usage: { inputTokens: 1, outputTokens: 1 },
          });
        }
        return stubTurn({ text: "finished smart turn", usage: { inputTokens: 1, outputTokens: 1 } });
      }),
    );
    try {
      outside = join(h.base, "held-outside.txt");
      const started = data(
        await h.value().call("start_run", { prompt: "write outside", projectRoot: h.root, mode: "smart", waitSeconds: 5 }),
      );
      const sessionId = started.sessionId as string;
      let held = started.held as any[] | undefined;
      if (!held || held.length === 0) {
        const checked = data(await h.value().call("check_run", { sessionId, waitSeconds: 0 }));
        held = checked.held as any[] | undefined;
      }
      expect(held?.length).toBe(1);
      const action = held![0];
      expect(action.tool).toBe("write_file");
      expect(action.argHash).toMatch(/^[0-9a-f]{64}$/);
      expect(typeof action.reason).toBe("string");
      expect(existsSync(outside)).toBe(false);
      expect(
        await errorText(
          h.value().call("answer_held", { sessionId, heldId: action.heldId, argHash: "0".repeat(64), decision: "yes" }),
        ),
      ).toContain("argHash does not match");
      const res = data(
        await h.value().call("answer_held", { sessionId, heldId: action.heldId, argHash: action.argHash, decision: "yes" }),
      );
      expect(res).toMatchObject({ sessionId, heldId: action.heldId, accepted: true });
      const deadline = Date.now() + 5000;
      while (!existsSync(outside) && Date.now() < deadline) {
        data(await h.value().call("check_run", { sessionId, waitSeconds: 0 }));
      }
      expect(readFileSync(outside, "utf8")).toBe("held-outside");
    } finally {
      await h.cleanup();
    }
  });
});
