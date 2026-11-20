import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { READ_NOTE_TOKEN, runLiveSmoke } from "../scripts/live-smoke.ts";

const FAKE_CRED = ["smoke", "test", "cred", "02"].join("-");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function freshDir(prefix: string) {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const stateDir = join(base, "state");
  mkdirSync(stateDir, { recursive: true });
  return { base, stateDir };
}

const jsonRes = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

describe("live-smoke unknown cost continuation and mid-run cap exit report loss", () => {
  test("stops instead of sending further live task requests when cost is unknown (cost_unknown)", async () => {
    const { stateDir } = freshDir("rt2-c-smoke-unknown-");
    let taskRequestsAfterReach = 0;

    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: { role: string; content?: string }[] };
      const msgs = body.messages ?? [];
      const userFirst = msgs.find((m) => m.role === "user")?.content ?? "";
      if (userFirst.includes("Reply with the single word")) {
        return jsonRes({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 1 },
        });
      }
      taskRequestsAfterReach++;
      return jsonRes({
        choices: [
          {
            message: {
              role: "assistant",
              content: "",
              tool_calls: [{ id: "c1", type: "function", function: { name: "current_time", arguments: "{}" } }],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 50, completion_tokens: 10 },
      });
    }) as unknown as typeof fetch;

    await runLiveSmoke({
      stateDir,
      model: "unpriced-model-v1",
      capUsd: 2.0,
      env: { HARNESS_LIVE: "1", OPENCODE_GO_API_KEY: FAKE_CRED, HARNESS_DISABLE_PRICE_FETCH: "1" },
      fetchImpl,
      writeOut: () => {},
      writeErr: () => {},
    });

    expect(taskRequestsAfterReach).toBeLessThanOrEqual(1);
  });

  test("still writes the live-smoke report when spend cap is reached mid-run after task 1", async () => {
    const { stateDir } = freshDir("rt2-c-smoke-midcap-");
    writeFileSync(join(stateDir, "live-spend.json"), JSON.stringify({ totalUsd: 1.995, runs: [] }), "utf8");

    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: { role: string; content?: string }[] };
      const msgs = body.messages ?? [];
      const userFirst = msgs.find((m) => m.role === "user")?.content ?? "";
      const hasTool = msgs.some((m) => m.role === "tool");
      if (userFirst.includes("Reply with the single word")) {
        return jsonRes({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 1, opencode: { list_cost: 0.001 } },
        });
      }
      if (!hasTool) {
        return jsonRes({
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [{ id: "c1", type: "function", function: { name: "current_time", arguments: "{}" } }],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 10, opencode: { list_cost: 0.002 } },
        });
      }
      return jsonRes({
        choices: [{ message: { role: "assistant", content: `done ${READ_NOTE_TOKEN}` }, finish_reason: "stop" }],
        usage: { prompt_tokens: 60, completion_tokens: 10, opencode: { list_cost: 0.003 } },
      });
    }) as unknown as typeof fetch;

    const stdoutLines: string[] = [];
    const res = await runLiveSmoke({
      stateDir,
      capUsd: 2.0,
      env: { HARNESS_LIVE: "1", OPENCODE_GO_API_KEY: FAKE_CRED, HARNESS_DISABLE_PRICE_FETCH: "1" },
      fetchImpl,
      writeOut: (t) => stdoutLines.push(t),
      writeErr: () => {},
    });

    expect(res.exitCode).toBe(3);
    expect(res.report).toBeDefined();
    expect(existsSync(join(stateDir, "live-smoke")) && readdirSync(join(stateDir, "live-smoke")).length).toBe(1);
  });
});
