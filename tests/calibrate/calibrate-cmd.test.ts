import { defaultCatalog } from "../../src/tools/catalog.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCalibratedProfile } from "../../src/calibrate/profile-store.ts";
import { LONG_ARGUMENT_TEXT } from "../../src/calibrate/probes/long-argument.ts";
import { USER_CONFIG_ENV } from "../../src/core/app-name.ts";
import { CALIBRATE_USAGE, runCalibrateCommand } from "../../src/runtime/calibrate-cmd.ts";
import { runCli } from "../../src/runtime/cli.ts";
import { createFakeServer, jsonResponse, sseResponse, type RecordedRequest } from "./fake-server.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setup(config?: Record<string, unknown>): { base: string; state: string; proj: string; dbPath: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-cal-cmd-"));
  tempDirs.push(base);
  const state = join(base, "state");
  const proj = join(base, "proj");
  mkdirSync(state, { recursive: true });
  mkdirSync(proj, { recursive: true });
  if (config !== undefined) {
    writeFileSync(join(base, "config.json"), JSON.stringify(config), "utf8");
  }
  return { base, state, proj, dbPath: join(base, "runs.db") };
}

async function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void> | void,
): Promise<void> {
  const keys = Object.keys(overrides);
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    const next = overrides[k];
    if (next === undefined) delete process.env[k];
    else process.env[k] = next;
  }
  try {
    await fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const CLEAN_ENV: Record<string, string | undefined> = {
  OPENCODE_GO_API_KEY: undefined,
  OPENCODE_GO_MODEL: undefined,
  OPENCODE_GO_BASE_URL: undefined,
  OPENCODE_GO_API_BASE: undefined,
  DEEPSEEK_API_KEY: undefined,
  HARNESS_DISABLE_PRICE_FETCH: "1",
  [USER_CONFIG_ENV]: undefined,
};

function createHappyServer() {
  return createFakeServer([
    (url, body, req) => {
      if (req.method === "GET" && url.endsWith("/v1/models")) {
        return jsonResponse({ data: [{ id: "m-test", max_model_len: 32768 }] }, 200);
      }
      if (req.method === "GET") {
        return jsonResponse({ error: "not found" }, 404);
      }
      if (!url.endsWith("/chat/completions") || typeof body !== "object" || body === null) {
        return jsonResponse({ error: "bad route" }, 404);
      }
      const b = body as Record<string, unknown>;
      const messages = Array.isArray(b.messages) ? (b.messages as Array<Record<string, unknown>>) : [];
      const first = String(messages[0]?.content ?? "");
      const last = String(messages[messages.length - 1]?.content ?? "");

      if (first === "Reply with OK" && "max_tokens" in b && !("stream_options" in b)) {
        return jsonResponse({ error: { message: "Unsupported parameter: max_tokens" } }, 400);
      }
      if (first === "Reply with OK" && "max_completion_tokens" in b && !("stream_options" in b)) {
        return jsonResponse({ choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }, 200);
      }
      if (b.stream === true && Array.isArray(b.tools)) {
        return sseResponse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "get_weather", arguments: '{"city":' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"Tokyo"}' } }] }, finish_reason: "tool_calls" }] },
          "[DONE]",
        ]);
      }
      if (b.stream === true) {
        return sseResponse([
          { choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] },
          { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } },
          "[DONE]",
        ]);
      }
      if (b.tool_choice === "required") {
        return jsonResponse({
          choices: [{ message: { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Tokyo"}' } }] }, finish_reason: "tool_calls" }],
        });
      }
      if (first.includes("write_note")) {
        return jsonResponse({
          choices: [{ message: { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "write_note", arguments: JSON.stringify({ text: LONG_ARGUMENT_TEXT }) } }] }, finish_reason: "tool_calls" }],
        });
      }
      if (first.includes("Tokyo and Paris")) {
        return jsonResponse({
          choices: [{
            message: {
              role: "assistant",
              tool_calls: [
                { id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Tokyo"}' } },
                { id: "c2", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } },
              ],
            },
            finish_reason: "tool_calls",
          }],
        });
      }
      if (Array.isArray(b.tools)) {
        return jsonResponse({
          choices: [{ message: { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Tokyo"}' } }] }, finish_reason: "tool_calls" }],
        });
      }
      if (last === "Reply with alpha.") {
        return jsonResponse({
          choices: [{ message: { role: "assistant", content: "alpha" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 2000, completion_tokens: 2 },
        });
      }
      if (last === "Reply with beta.") {
        return jsonResponse({
          choices: [{ message: { role: "assistant", content: "beta" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 2000, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 1500 } },
        });
      }
      if (first.endsWith("Reply with OK.")) {
        return jsonResponse({
          choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 4096, completion_tokens: 2 },
        });
      }
      return jsonResponse({
        choices: [{ message: { role: "assistant", content: "OK", reasoning_content: "think" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0 } },
      });
    },
  ]);
}

describe("calibrate command", () => {
  test("runs probes in order, propagates maxTokensField, prints lines, and writes profile", async () => {
    const { state, proj } = setup({
      providers: {
        local: { baseUrl: "http://127.0.0.1:11434/v1", model: "m-test", apiKey: "local-secret-marker" },
      },
    });
    const server = createHappyServer();
    const stderrLines: string[] = [];
    const fixedNow = Date.UTC(2026, 10, 19, 14, 0, 0);

    await withEnv(CLEAN_ENV, async () => {
      const res = await runCalibrateCommand({ knownTools: defaultCatalog().knownTools,
        stateDir: state,
        projectRoot: proj,
        provider: "local",
        contextTokens: 512,
        fetch: server.fetch,
        nowMs: () => fixedNow,
        writeErr: (line) => stderrLines.push(line),
      });

      expect(res.exitCode).toBe(0);
      expect(stderrLines[0]).toContain("about 12 small requests to local/m-test");

      const lines = res.output.split("\n");
      const probeNames = lines.slice(0, 10).map((l) => l.split(":")[0]);
      expect(probeNames).toEqual([
        "max-tokens",
        "server-type",
        "tool-call",
        "stream-tools",
        "parallel",
        "tool-choice-required",
        "long-argument",
        "usage-fields",
        "cache-reuse",
        "effective-context",
      ]);
      expect(res.output).toContain("fields:");
      expect(res.output).toContain(join(state, "profiles", "local", "m-test.json"));

      const postRequests = server.requests.filter(
        (r): r is RecordedRequest & { body: Record<string, unknown> } =>
          r.method === "POST" && typeof r.body === "object" && r.body !== null,
      );
      const laterPosts = postRequests.slice(2);
      expect(laterPosts.length).toBe(10);
      for (const req of laterPosts) {
        expect("max_completion_tokens" in req.body).toBe(true);
        expect("max_tokens" in req.body).toBe(false);
      }

      const saved = readCalibratedProfile(state, "local", "m-test");
      expect(saved).not.toBeNull();
      expect(saved!.baseUrl).toBe("http://127.0.0.1:11434/v1");
      expect(saved!.probedAt).toBe(new Date(fixedNow).toISOString());
      expect(saved!.fields).toEqual({
        maxTokensField: "max_completion_tokens",
        streaming: true,
        streamingToolCalls: true,
        includeUsage: true,
        cachedInsideInput: true,
      });

      const raw = readFileSync(join(state, "profiles", "local", "m-test.json"), "utf8");
      expect(raw).not.toContain("local-secret-marker");
      expect(raw).not.toContain("Authorization");
    });
  });

  test("exits 0 and saves profile even when some probes fail", async () => {
    const { state, proj } = setup({
      providers: {
        local: { baseUrl: "http://127.0.0.1:11434/v1", model: "m-partial" },
      },
    });
    const server = createFakeServer([
      (_url, body, req) => {
        if (req.method === "GET") return jsonResponse({ error: "nope" }, 404);
        const b = body as Record<string, unknown>;
        if (Array.isArray(b.tools)) return jsonResponse({ choices: [{ message: { content: "nope" }, finish_reason: "stop" }] }, 200);
        return jsonResponse({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }, 200);
      },
    ]);

    await withEnv(CLEAN_ENV, async () => {
      const res = await runCalibrateCommand({ knownTools: defaultCatalog().knownTools,
        stateDir: state,
        projectRoot: proj,
        provider: "local",
        fetch: server.fetch,
        writeErr: () => {},
      });
      expect(res.exitCode).toBe(0);
      expect(res.output).toContain("tool-call: fail");
      expect(readCalibratedProfile(state, "local", "m-partial")).not.toBeNull();
    });
  });

  test("exits 1 and writes no file when every probe errors", async () => {
    const { state, proj } = setup({
      providers: {
        local: { baseUrl: "http://127.0.0.1:11434/v1", model: "m-down" },
      },
    });
    const failingFetch = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;

    await withEnv(CLEAN_ENV, async () => {
      const res = await runCalibrateCommand({ knownTools: defaultCatalog().knownTools,
        stateDir: state,
        projectRoot: proj,
        provider: "local",
        fetch: failingFetch,
        writeErr: () => {},
      });
      expect(res.exitCode).toBe(1);
      expect(res.output).toContain("max-tokens: error");
      expect(existsSync(join(state, "profiles", "local", "m-down.json"))).toBe(false);
    });
  });

  test("exits 2 with usage on missing provider or model, and exits 2 on missing required key", async () => {
    const { state, proj, dbPath } = setup({
      providers: {
        local: { baseUrl: "http://127.0.0.1:11434/v1" },
      },
    });

    await withEnv(CLEAN_ENV, async () => {
      const noProvider = await runCli(["calibrate", "--state-dir", state, "--project-root", proj, "--db", dbPath]);
      expect(noProvider.exitCode).toBe(2);
      expect(noProvider.output).toBe(CALIBRATE_USAGE);

      const noModel = await runCli([
        "calibrate",
        "local",
        "--state-dir",
        state,
        "--project-root",
        proj,
        "--db",
        dbPath,
      ]);
      expect(noModel.exitCode).toBe(2);
      expect(noModel.output).toBe(CALIBRATE_USAGE);

      const noKey = await runCli([
        "calibrate",
        "deepseek",
        "--state-dir",
        state,
        "--project-root",
        proj,
        "--db",
        dbPath,
      ]);
      expect(noKey.exitCode).toBe(2);
      expect(String(noKey.output)).toContain("DEEPSEEK_API_KEY is not set");
      expect(String(noKey.output)).toContain("providers.deepseek.apiKey");
      expect(existsSync(join(state, "profiles"))).toBe(false);
    });
  });

  test("resolves model via --model > config > defaultModel and wires runCli", async () => {
    const { state, proj, dbPath } = setup({
      providers: {
        deepseek: { apiKey: "test-ds-key", model: "cfg-model" },
      },
    });
    const server = createHappyServer();
    const prevFetch = globalThis.fetch;
    globalThis.fetch = server.fetch;

    try {
      await withEnv(CLEAN_ENV, async () => {
        const res = await runCli([
          "calibrate",
          "deepseek",
          "--model",
          "cli-model",
          "--state-dir",
          state,
          "--project-root",
          proj,
          "--db",
          dbPath,
        ]);
        expect(res.exitCode).toBe(0);
        expect(readCalibratedProfile(state, "deepseek", "cli-model")).not.toBeNull();
        expect(readCalibratedProfile(state, "deepseek", "cfg-model")).toBeNull();
      });
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
