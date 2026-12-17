import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfigFile } from "../src/config/operator.ts";
import { compile, compilePrefix } from "../src/context/compiler.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createAnthropicProvider, type AnthropicOptions } from "../src/providers/anthropic.ts";
import { assembleResponse } from "../src/providers/assemble.ts";
import { createFallbackProvider } from "../src/providers/fallback.ts";
import { parsePriceCatalog } from "../src/providers/price-catalog.ts";
import { priceTurn, type PriceCatalogSource } from "../src/providers/pricing.ts";
import { ANTHROPIC, type DialectProfile } from "../src/providers/profiles.ts";
import { createStubProvider } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";
import { runCalibrateCommand } from "../src/runtime/calibrate-cmd.ts";
import { profileFor, resolveNamedProvider } from "../src/runtime/provider-registry.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const FAKE_KEY = ["anth", "test", "cred", "01"].join("-");

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: string;
}

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function freshDir(prefix = "lma-anth-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function mockFetch(responses: (() => Response)[], seen: Seen[] = []): typeof fetch {
  let i = 0;
  return (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), headers: init?.headers as Record<string, string>, body: String(init?.body) });
    const make = responses[Math.min(i++, responses.length - 1)]!;
    return make();
  }) as typeof fetch;
}

const json = (obj: unknown, status = 200, headers: Record<string, string> = {}) => () =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } });

const sse = (chunks: unknown[], split = 13) => () => {
  const all = new TextEncoder().encode(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(""));
  const parts: Uint8Array[] = [];
  for (let i = 0; i < all.length; i += split) parts.push(all.slice(i, i + split));
  return new Response(
    new ReadableStream({
      start(ctrl) {
        for (const p of parts) ctrl.enqueue(p);
        ctrl.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
};

function makeProvider(
  responses: (() => Response)[],
  seen: Seen[] = [],
  over: Partial<AnthropicOptions> = {},
  profile: DialectProfile = ANTHROPIC,
) {
  const sleeps: number[] = [];
  const p = createAnthropicProvider(profile, {
    apiKey: FAKE_KEY,
    fetchImpl: mockFetch(responses, seen),
    random: () => 0.5,
    nowMs: () => 0,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...over,
  });
  return { p, sleeps };
}

const streamToolFixture = [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: [],
      model: "claude-opus-5-5",
      stop_reason: null,
      usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 4000, output_tokens: 1 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Let me" } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "EqQBCgIYAh..." } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Reading it." } },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"path":' } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '"a.ts"}' } },
  { type: "content_block_stop", index: 2 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 87 } },
  { type: "message_stop" },
];

const loopManifest: GraphManifestSpec = {
  id: "anth-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 3, prompt: "hi", terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

describe("Anthropic provider transport and wire", () => {
  test("posts compiled body byte-for-byte to /messages with required headers and never leaks the key in logged events", async () => {
    const seen: Seen[] = [];
    const prefix = compilePrefix(defaultRegistry());
    const compiled = compile(prefix, [{ kind: "user_text", text: "hi" }], { passBack: "omit-as-run", profile: ANTHROPIC });
    compiled.headers = { "x-custom-trace": "trace-42" };

    const { p } = makeProvider([json({ id: "m1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 2 } })], seen);
    expect(p.capabilities).toEqual({ streaming: true, streamingToolCalls: true, passBack: "omit-as-run", wire: "anthropic" });

    const r = await assembleResponse(p.send(compiled, new AbortController().signal), { toolNames: compiled.toolNames });
    expect(r.text).toBe("ok");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(seen[0]!.headers["x-api-key"]).toBe(FAKE_KEY);
    expect(seen[0]!.headers["anthropic-version"]).toBe("2023-06-01");
    expect(seen[0]!.headers["content-type"]).toBe("application/json");
    expect(seen[0]!.headers["x-custom-trace"]).toBe("trace-42");
    expect(seen[0]!.body).toBe(JSON.stringify(compiled.body));

    const root = freshDir();
    const db = openLog(":memory:");
    const errSeen: Seen[] = [];
    const { p: errProv } = makeProvider(
      [json({ type: "error", error: { type: "authentication_error", message: "invalid key" }, request_id: "req_1" }, 401)],
      errSeen,
    );
    await runGraph(db, "anth-key-check", loopManifest, {
      mode: "build",
      projectRoot: root,
      stateDir: join(root, "state"),
      provider: errProv,
      profile: ANTHROPIC,
    });
    const serialized = JSON.stringify(readRun(db, "anth-key-check"));
    expect(serialized).not.toContain(FAKE_KEY);
    expect(serialized).not.toContain("x-api-key");
  });

  test("streamed and non-streamed tool-call turns assemble identically", async () => {
    const req: CompiledRequest = { body: { model: "claude-opus-5-5", messages: [] }, toolNames: ["read_file"] };
    const { p: streamed } = makeProvider([sse(streamToolFixture)]);
    const sResp = await assembleResponse(streamed.send(req, new AbortController().signal), { toolNames: req.toolNames });
    expect(sResp.reasoning).toEqual([{ field: "thinking", text: "Let me", opaque: { signature: "EqQBCgIYAh..." } }]);
    expect(sResp.text).toBe("Reading it.");
    expect(sResp.toolCalls).toEqual([{ id: "toolu_1", idGenerated: false, name: "read_file", args: { path: "a.ts" } }]);
    expect(sResp.order).toEqual(["thinking", "text", "tool_use"]);
    expect(sResp.usage).toEqual({ inputTokens: 4312, outputTokens: 87, cacheReadTokens: 4000, cacheWriteTokens: 300 });

    const { p: nonStream } = makeProvider([
      json({
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Let me", signature: "EqQBCgIYAh..." },
          { type: "text", text: "Reading it." },
          { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 4000, output_tokens: 87 },
      }),
    ]);
    const nResp = await assembleResponse(nonStream.send(req, new AbortController().signal), { toolNames: req.toolNames });
    expect(nResp).toEqual(sResp);
  });

  test("529 retries then succeeds; 429 rate_limit_error honors retry-after; 429 spend limit and 400 invalid_request_error do not retry; mid-stream error does not retry", async () => {
    const req: CompiledRequest = { body: { model: "claude-opus-5-5", messages: [] }, toolNames: [] };
    const okMsg = json({ id: "m1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 1 } });

    const seen529: Seen[] = [];
    const { p: p529 } = makeProvider(
      [json({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, 529), okMsg],
      seen529,
    );
    const r529 = await assembleResponse(p529.send(req, new AbortController().signal), { toolNames: [] });
    expect(seen529).toHaveLength(2);
    expect(r529.text).toBe("ok");

    const seen429: Seen[] = [];
    const { p: p429, sleeps: sleeps429 } = makeProvider(
      [json({ type: "error", error: { type: "rate_limit_error", message: "Slow down" } }, 429, { "retry-after": "3" }), okMsg],
      seen429,
    );
    const r429 = await assembleResponse(p429.send(req, new AbortController().signal), { toolNames: [] });
    expect(seen429).toHaveLength(2);
    expect(sleeps429[0]).toBe(3000);
    expect(r429.text).toBe("ok");

    const seenSpend: Seen[] = [];
    const { p: pSpend } = makeProvider(
      [json({ type: "error", error: { type: "enforced_spend_limit_reached", message: "Spend limit reached" } }, 429)],
      seenSpend,
    );
    const rSpend = await assembleResponse(pSpend.send(req, new AbortController().signal), { toolNames: [] });
    expect(seenSpend).toHaveLength(1);
    expect(rSpend.error).toMatchObject({ kind: "spend_limit", status: 429, fallbackEligible: false });

    const seen400: Seen[] = [];
    const { p: p400 } = makeProvider(
      [json({ type: "error", error: { type: "invalid_request_error", message: "max_tokens: invalid" }, request_id: "req_bad" }, 400)],
      seen400,
    );
    const r400 = await assembleResponse(p400.send(req, new AbortController().signal), { toolNames: [] });
    expect(seen400).toHaveLength(1);
    expect(r400.error).toMatchObject({ kind: "bad_request", status: 400, fallbackEligible: false });
    expect(r400.error!.message).toContain("invalid_request_error");
    expect(r400.error!.message).toContain("max_tokens: invalid");
    expect(r400.error!.message).not.toContain(FAKE_KEY);

    const seenMid: Seen[] = [];
    const { p: pMid } = makeProvider(
      [
        sse([
          { type: "message_start", message: { id: "m1", type: "message", role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "par" } },
          { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
        ]),
        okMsg,
      ],
      seenMid,
    );
    const rMid = await assembleResponse(pMid.send(req, new AbortController().signal), { toolNames: [] });
    expect(seenMid).toHaveLength(1);
    expect(rMid.error).toMatchObject({ kind: "server", fallbackEligible: false });
    expect(rMid.error!.message).toContain("overloaded_error");
  });
});

describe("Anthropic profile, registry, config, fallback, calibrate, and pricing", () => {
  test("dialect: anthropic with custom baseUrl copies profile flags without built-in key and compiles effort to output_config", () => {
    const dir = freshDir();
    const cfgPath = join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        providers: {
          "my-anth": { baseUrl: "https://proxy.example/anthropic", dialect: "anthropic", apiKey: "proxy-key", effort: "high", maxOutputTokens: 16000 },
        },
      }),
      "utf8",
    );
    const loaded = readConfigFile(cfgPath)!;
    expect(loaded.warnings).toEqual([]);
    const named = resolveNamedProvider("my-anth", loaded.config.providers);
    expect(named).not.toBeNull();
    expect(named!.provider.capabilities).toEqual({ streaming: true, streamingToolCalls: true, passBack: "omit-as-run", wire: "anthropic" });
    expect(named!.profile.baseUrl).toBe("https://proxy.example/anthropic");
    expect(named!.profile.apiKeyEnv).toBeUndefined();
    expect(named!.profile.defaultModel).toBeUndefined();
    expect(named!.profile.wire).toBe("anthropic");
    expect(named!.profile.cacheWriteInsideInput).toBe(true);
    expect(named!.profile.effort).toBe("high");
    expect(named!.profile.maxOutputTokens).toBe(16000);

    const compiled = compile(compilePrefix(defaultRegistry()), [{ kind: "user_text", text: "hi" }], {
      passBack: named!.provider.capabilities.passBack,
      profile: named!.profile,
      model: "claude-opus-5-5",
    });
    expect(compiled.body.output_config).toEqual({ effort: "high" });
    expect(compiled.body.max_tokens).toBe(16000);

    const badEffort = join(dir, "bad-effort.json");
    writeFileSync(badEffort, JSON.stringify({ providers: { anthropic: { effort: "turbo" } } }), "utf8");
    expect(() => readConfigFile(badEffort)).toThrow(/providers\.anthropic\.effort/);

    const badMax = join(dir, "bad-max.json");
    writeFileSync(badMax, JSON.stringify({ providers: { anthropic: { maxOutputTokens: 0 } } }), "utf8");
    expect(() => readConfigFile(badMax)).toThrow(/providers\.anthropic\.maxOutputTokens/);
  });

  test("fallback rejects mixed-wire chains", () => {
    const oai = createStubProvider([], { wire: "openai", passBack: "omit-as-run" });
    const anth = createStubProvider([], { wire: "anthropic", passBack: "omit-as-run" });
    expect(() => createFallbackProvider([{ provider: oai }, { provider: anth }])).toThrow(/wire/i);
    expect(() => createFallbackProvider([{ provider: anth }, { provider: oai }])).toThrow(/wire/i);
    expect(() => createFallbackProvider([{ provider: anth }, { provider: createStubProvider([], { wire: "anthropic", passBack: "omit-as-run" }) }])).not.toThrow();
  });

  test("calibrate refuses anthropic-wire providers with exit 2 and a one-line reason", async () => {
    const dir = freshDir();
    const state = join(dir, "state");
    const proj = join(dir, "proj");
    const res = await runCalibrateCommand({ knownTools: defaultCatalog().knownTools, stateDir: state, projectRoot: proj, provider: "anthropic" });
    expect(res.exitCode).toBe(2);
    expect(res.output.split("\n")).toHaveLength(1);
    expect(res.output).toContain("anthropic");

    const custom = profileFor("custom-anth", { baseUrl: "https://proxy.example/v1", dialect: "anthropic" });
    expect(custom.wire).toBe("anthropic");
  });

  test("pricing with cacheWriteInsideInput subtracts cacheRead and cacheWrite from inputTokens", () => {
    const catalog: PriceCatalogSource = {
      source: "snapshot",
      catalog: parsePriceCatalog({
        anthropic: {
          models: {
            "claude-opus-5-5": {
              cost: { text: { input: { price: 4, cache: { read: 0.2, write: 5 } }, output: { price: 20 } } },
            },
          },
        },
      })!,
    };
    const usd = priceTurn(
      { inputTokens: 1000, cacheReadTokens: 400, cacheWriteTokens: 100, outputTokens: 200 },
      { profile: ANTHROPIC, model: "claude-opus-5-5", catalog, nowMs: 0 },
    );
    // 500 uncached @ $4/M + 400 cache read @ $0.2/M + 100 cache write @ $5/M + 200 output @ $20/M
    expect(usd).toBeCloseTo((500 * 4 + 400 * 0.2 + 100 * 5 + 200 * 20) / 1_000_000, 12);

    const noWriteInsideUsd = priceTurn(
      { inputTokens: 1000, cacheReadTokens: 400, cacheWriteTokens: 100, outputTokens: 200 },
      { profile: { ...ANTHROPIC, cacheWriteInsideInput: false }, model: "claude-opus-5-5", catalog, nowMs: 0 },
    );
    expect(noWriteInsideUsd).toBeCloseTo((600 * 4 + 400 * 0.2 + 100 * 5 + 200 * 20) / 1_000_000, 12);

    const negative = priceTurn(
      { inputTokens: 450, cacheReadTokens: 400, cacheWriteTokens: 100, outputTokens: 200 },
      { profile: ANTHROPIC, model: "claude-opus-5-5", catalog, nowMs: 0 },
    );
    expect(negative).toBeNull();
  });
});
