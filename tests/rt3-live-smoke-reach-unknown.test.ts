import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLiveSmoke } from "../scripts/live-smoke.ts";

const jsonRes = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

describe("rt3: live-smoke keeps sending task requests after unknown reachability cost", () => {
  test("no task-phase live requests are sent when reachability cost is unknown", async () => {
    const base = mkdtempSync(join(tmpdir(), "r3d-smoke-"));
    try {
      const stateDir = join(base, "state");
      mkdirSync(stateDir, { recursive: true });
      let taskRequests = 0;

      const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: { role: string; content?: unknown }[] };
        const msgs = body.messages ?? [];
        const userFirst = String(msgs.find((m) => m.role === "user")?.content ?? "");
        if (userFirst.includes("Reply with the single word")) {
          return jsonRes({
            choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 1 },
          });
        }
        taskRequests++;
        return jsonRes({
          choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 50, completion_tokens: 10 },
        });
      }) as unknown as typeof fetch;

      const result = await runLiveSmoke({
        stateDir,
        model: "unpriced-model-v1",
        capUsd: 2.0,
        env: {
          HARNESS_LIVE: "1",
          OPENCODE_GO_API_KEY: ["test", "k"].join("-"),
          HARNESS_DISABLE_PRICE_FETCH: "1",
        },
        fetchImpl,
        writeOut: () => {},
        writeErr: () => {},
      });

      expect(taskRequests).toBe(0);
      expect(result.exitCode).toBe(1);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
