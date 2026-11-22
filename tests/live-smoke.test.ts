import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import {
  COMPACT_FACT_TOKEN,
  READ_NOTE_TOKEN,
  runLiveSmoke,
  type LiveSpendFile,
} from "../scripts/live-smoke.ts";
import { createAnthropicMockServer } from "./anthropic/mock-server.ts";

const FAKE_KEY = ["smoke", "test", "cred", "01"].join("-");
const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function freshDir(prefix = "lma-smoke-test-"): { base: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const stateDir = join(base, "state");
  mkdirSync(stateDir, { recursive: true });
  return { base, stateDir };
}

const jsonRes = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

const SUMMARY_TEXT = SUMMARY_SECTIONS.map((s) =>
  s === "Files touched" ? `## ${s}\nfile1.txt: ${COMPACT_FACT_TOKEN}` : `## ${s}\nnotes`,
).join("\n");

function makeGoMockFetch() {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url: String(url), body });
    const msgs = (body.messages ?? []) as { role: string; content?: string; tool_calls?: unknown[] }[];
    const userFirst = msgs.find((m) => m.role === "user")?.content ?? "";
    const last = msgs[msgs.length - 1]?.content ?? "";

    const reply = (
      choice: { content?: string; reasoning_content?: string; tool_calls?: unknown[]; finish_reason: string },
      usage: { prompt: number; out: number; cached: number; reasoning?: number; cost: number },
    ) =>
      jsonRes({
        choices: [
          {
            message: {
              role: "assistant",
              ...(choice.content !== undefined ? { content: choice.content } : {}),
              ...(choice.reasoning_content !== undefined ? { reasoning_content: choice.reasoning_content } : {}),
              ...(choice.tool_calls ? { tool_calls: choice.tool_calls } : {}),
            },
            finish_reason: choice.finish_reason,
          },
        ],
        usage: {
          prompt_tokens: usage.prompt + usage.cached,
          completion_tokens: usage.out,
          prompt_tokens_details: { cached_tokens: usage.cached },
          ...(usage.reasoning !== undefined ? { completion_tokens_details: { reasoning_tokens: usage.reasoning } } : {}),
          cost: 0,
          opencode: { list_cost: usage.cost },
        },
      });

    if (userFirst.includes("Reply with the single word")) {
      return reply({ content: "ok", finish_reason: "stop" }, { prompt: 20, out: 1, cached: 0, cost: 0.001 });
    }
    if (last.includes("Stop working on the task")) {
      return reply({ content: SUMMARY_TEXT, finish_reason: "stop" }, { prompt: 1800, out: 40, cached: 600, cost: 0.002 });
    }
    if (userFirst.includes("current UTC time")) {
      const hasTool = msgs.some((m) => m.role === "tool");
      if (!hasTool) {
        return reply(
          {
            content: "",
            reasoning_content: "calling time tool",
            tool_calls: [{ id: "call_time", type: "function", function: { name: "current_time", arguments: "{}" } }],
            finish_reason: "tool_calls",
          },
          { prompt: 100, out: 15, cached: 50, reasoning: 5, cost: 0.002 },
        );
      }
      return reply({ content: "The UTC time was retrieved.", finish_reason: "stop" }, { prompt: 200, out: 10, cached: 100, cost: 0.002 });
    }
    if (userFirst.includes("notes.txt")) {
      const hasTool = msgs.some((m) => m.role === "tool");
      if (!hasTool) {
        return reply(
          {
            content: "",
            tool_calls: [{ id: "call_note", type: "function", function: { name: "read_file", arguments: '{"path":"notes.txt"}' } }],
            finish_reason: "tool_calls",
          },
          { prompt: 120, out: 15, cached: 40, cost: 0.002 },
        );
      }
      return reply({ content: `Token is ${READ_NOTE_TOKEN}`, finish_reason: "stop" }, { prompt: 220, out: 12, cached: 120, cost: 0.002 });
    }

    const toolCount = msgs.filter((m) => m.role === "tool").length;
    const sawSummary = msgs.some((m) => m.role === "user" && String(m.content).includes("(This summary replaces events "));
    if (!sawSummary && toolCount < 2) {
      const file = toolCount === 0 ? "file1.txt" : "file2.txt";
      return reply(
        {
          content: "",
          tool_calls: [{ id: `call_f${toolCount + 1}`, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: file }) } }],
          finish_reason: "tool_calls",
        },
        { prompt: 1400 + toolCount * 1300, out: 20, cached: 400, cost: 0.003 },
      );
    }
    if (sawSummary && toolCount < 2) {
      return reply(
        {
          content: "",
          tool_calls: [{ id: "call_f3", type: "function", function: { name: "read_file", arguments: '{"path":"file3.txt"}' } }],
          finish_reason: "tool_calls",
        },
        { prompt: 900, out: 20, cached: 500, cost: 0.003 },
      );
    }
    return reply({ content: `Beacon code: ${COMPACT_FACT_TOKEN}`, finish_reason: "stop" }, { prompt: 2500, out: 15, cached: 1000, cost: 0.003 });
  }) as unknown as typeof fetch;

  return { fetchImpl, calls };
}

describe("L2 live-smoke script", () => {
  test("without HARNESS_LIVE=1 exits 2 without touching spend file or calling fetchImpl", async () => {
    const { base } = freshDir("nolive");
    const stateDir = join(base, "uncreated-state");
    let fetched = 0;
    const errs: string[] = [];
    const res = await runLiveSmoke({
      stateDir,
      env: { HARNESS_DISABLE_PRICE_FETCH: "1" },
      fetchImpl: (async () => {
        fetched++;
        return jsonRes({});
      }) as unknown as typeof fetch,
      writeErr: (l) => errs.push(l),
    });
    expect(res.exitCode).toBe(2);
    expect(fetched).toBe(0);
    expect(existsSync(join(stateDir, "live-spend.json"))).toBe(false);
    expect(existsSync(stateDir)).toBe(false);
    expect(errs[0]).toContain("HARNESS_LIVE=1");
  });

  test("missing API key exits 2 naming the env var without calling fetchImpl", async () => {
    const { stateDir } = freshDir("nokey");
    let fetched = 0;
    const errs: string[] = [];
    const res = await runLiveSmoke({
      stateDir,
      env: { HARNESS_LIVE: "1", HARNESS_DISABLE_PRICE_FETCH: "1" },
      fetchImpl: (async () => {
        fetched++;
        return jsonRes({});
      }) as unknown as typeof fetch,
      writeErr: (l) => errs.push(l),
    });
    expect(res.exitCode).toBe(2);
    expect(fetched).toBe(0);
    expect(errs[0]).toContain("OPENCODE_GO_API_KEY");
  });

  test("cap already reached exits 3 with no requests sent", async () => {
    const { stateDir } = freshDir("cap");
    writeFileSync(join(stateDir, "live-spend.json"), JSON.stringify({ totalUsd: 2.0, runs: [] }), "utf8");
    let fetched = 0;
    const errs: string[] = [];
    const res = await runLiveSmoke({
      stateDir,
      capUsd: 2,
      env: { HARNESS_LIVE: "1", OPENCODE_GO_API_KEY: FAKE_KEY, HARNESS_DISABLE_PRICE_FETCH: "1" },
      fetchImpl: (async () => {
        fetched++;
        return jsonRes({});
      }) as unknown as typeof fetch,
      writeErr: (l) => errs.push(l),
    });
    expect(res.exitCode).toBe(3);
    expect(fetched).toBe(0);
    expect(errs[0]).toContain("2");
  });

  test("Go-shaped mock runs all three tasks, forwards remaining cap as maxCostUsd, writes spend + report without key", async () => {
    const { stateDir } = freshDir("go-pass");
    writeFileSync(join(stateDir, "live-spend.json"), JSON.stringify({ totalUsd: 1.5, runs: [] }), "utf8");
    const { fetchImpl } = makeGoMockFetch();
    const stdoutLines: string[] = [];
    const res = await runLiveSmoke({
      stateDir,
      capUsd: 2.0,
      env: { HARNESS_LIVE: "1", OPENCODE_GO_API_KEY: FAKE_KEY, HARNESS_DISABLE_PRICE_FETCH: "1" },
      fetchImpl,
      nowMs: () => Date.UTC(2026, 10, 20, 10, 0, 0),
      random: () => 0.25,
      writeOut: (t) => stdoutLines.push(t),
      writeErr: () => {},
    });

    expect(res.exitCode).toBe(0);
    expect(res.report).toBeDefined();
    expect(stdoutLines).toHaveLength(1);
    const parsedOut = JSON.parse(stdoutLines[0]!) as typeof res.report;
    expect(parsedOut).toEqual(res.report);
    expect(res.report!.tasks.map((t) => [t.task, t.pass, t.status])).toEqual([
      ["tool_call", true, "succeeded"],
      ["read_and_answer", true, "succeeded"],
      ["compaction", true, "succeeded"],
    ]);
    expect(res.report!.tasks[0]!.hasReasoning).toBe(true);
    expect(res.report!.tasks[0]!.hasCacheReadTokens).toBe(true);
    expect(res.report!.tasks[0]!.priceSources).toEqual(["provider"]);
    expect(res.report!.tasks[0]!.finishReasons).toEqual(["tool_calls", "stop"]);
    expect(res.report!.tasks[2]!.compactions.ok).toBeGreaterThanOrEqual(1);
    expect(res.report!.tasks[2]!.compactions.failed).toBe(0);

    expect(res.report!.totals.spentThisRunUsd).toBeCloseTo(0.023, 12);
    expect(res.report!.totals.totalUsdAfter).toBeCloseTo(1.523, 12);
    expect(res.report!.totals.capUsd).toBe(2.0);

    const spend = JSON.parse(readFileSync(join(stateDir, "live-spend.json"), "utf8")) as LiveSpendFile;
    expect(spend.totalUsd).toBeCloseTo(1.523, 12);
    expect(spend.runs.map((r) => r.task)).toEqual(["reachability", "tool_call", "read_and_answer", "compaction"]);

    const db = openLog(join(stateDir, "harness.db"));
    const row = db.query("SELECT max_cost_usd FROM budgets WHERE run_id = ?").get(res.report!.tasks[0]!.runId) as { max_cost_usd: number };
    expect(row.max_cost_usd).toBeCloseTo(0.499, 12);
    db.close();

    const files = readdirSync(join(stateDir, "live-smoke"));
    expect(files).toHaveLength(1);
    const serialized = JSON.stringify(res.report) + readFileSync(join(stateDir, "live-spend.json"), "utf8");
    expect(serialized).not.toContain(FAKE_KEY);
  });

  test("Anthropic mock server runs task 1 (and tasks 2-3) cleanly", async () => {
    const { stateDir } = freshDir("anth-pass");
    const reachServer = createAnthropicMockServer([{ blocks: [{ type: "text", text: "ok" }] }]);
    const task1Server = createAnthropicMockServer([
      {
        blocks: [
          { type: "thinking", thinking: "check time" },
          { type: "tool_use", id: "t1", name: "current_time", input: {} },
        ],
        usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 200, output_tokens: 20 },
      },
      {
        blocks: [{ type: "text", text: "UTC time checked." }],
        usage: { input_tokens: 15, cache_creation_input_tokens: 0, cache_read_input_tokens: 300, output_tokens: 10 },
      },
    ]);
    const task2Server = createAnthropicMockServer([
      { blocks: [{ type: "tool_use", id: "t2", name: "read_file", input: { path: "notes.txt" } }] },
      { blocks: [{ type: "text", text: `Found ${READ_NOTE_TOKEN}` }] },
    ]);
    const task3Server = createAnthropicMockServer((body, _idx, info) => {
      if (info.isSummary) return { blocks: [{ type: "text", text: SUMMARY_TEXT }] };
      const msgs = body.messages as { role: string; content: { type: string; text?: string }[] }[];
      const sawSummary = msgs.some((m) =>
        m.role === "user" && m.content.some((b) => b.type === "text" && String(b.text ?? "").includes("(This summary replaces events ")),
      );
      const toolResults = msgs.flatMap((m) => (m.role === "user" ? m.content.filter((b) => b.type === "tool_result") : [])).length;
      if (!sawSummary && toolResults === 0) return { blocks: [{ type: "tool_use", id: "f1", name: "read_file", input: { path: "file1.txt" } }] };
      if (!sawSummary && toolResults === 1) return { blocks: [{ type: "tool_use", id: "f2", name: "read_file", input: { path: "file2.txt" } }] };
      if (sawSummary && toolResults === 0) return { blocks: [{ type: "tool_use", id: "f3", name: "read_file", input: { path: "file3.txt" } }] };
      return { blocks: [{ type: "text", text: `Code is ${COMPACT_FACT_TOKEN}` }] };
    });

    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: { content?: { text?: string }[] }[] };
      const firstText = body.messages?.[0]?.content?.[0]?.text ?? "";
      if (firstText.includes("Reply with the single word")) return reachServer.fetchImpl(url, init);
      if (firstText.includes("current UTC time")) return task1Server.fetchImpl(url, init);
      if (firstText.includes("notes.txt")) return task2Server.fetchImpl(url, init);
      return task3Server.fetchImpl(url, init);
    }) as unknown as typeof fetch;

    const res = await runLiveSmoke({
      provider: "anthropic",
      stateDir,
      env: { HARNESS_LIVE: "1", ANTHROPIC_API_KEY: FAKE_KEY, HARNESS_DISABLE_PRICE_FETCH: "1" },
      fetchImpl,
      nowMs: () => Date.UTC(2026, 10, 20, 11, 0, 0),
      random: () => 0.5,
      writeOut: () => {},
      writeErr: () => {},
    });

    expect(res.exitCode).toBe(0);
    expect(res.report!.tasks[0]!.pass).toBe(true);
    expect(res.report!.tasks[0]!.hasCacheReadTokens).toBe(true);
    expect(res.report!.tasks[0]!.cache.hitRatio).toBeCloseTo(500 / 625, 12);
  });

  test("reachability failure prints the Go Regions hint and exits 4", async () => {
    const { stateDir } = freshDir("reach-fail");
    const errs: string[] = [];
    const res = await runLiveSmoke({
      provider: "opencode-go",
      stateDir,
      env: { HARNESS_LIVE: "1", OPENCODE_GO_API_KEY: FAKE_KEY, HARNESS_DISABLE_PRICE_FETCH: "1" },
      fetchImpl: (async () => jsonRes({ error: { message: "region blocked" } }, 403)) as unknown as typeof fetch,
      writeErr: (l) => errs.push(l),
    });
    expect(res.exitCode).toBe(4);
    expect(errs[0]).toContain("Global");
    expect(errs[0]).toContain("Settings › Privacy › Regions");
  });
});
