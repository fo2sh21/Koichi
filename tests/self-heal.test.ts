import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { assembleResponse } from "../src/providers/assemble.ts";
import { createOpenAICompatProvider, type OpenAICompatOptions } from "../src/providers/openai-compat.ts";
import { localProfile, OPENCODE_GO, type DialectProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

const FAKE = ["test", "credential"].join("-");

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function mockFetch(responses: (() => Response)[], seen: Seen[] = []): typeof fetch {
  let i = 0;
  return (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), headers: init?.headers as Record<string, string>, body: String(init?.body) });
    const make = responses[Math.min(i++, responses.length - 1)];
    return make();
  }) as typeof fetch;
}

const json = (obj: unknown, status = 200, headers: Record<string, string> = {}) => () =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } });
const text = (body: string, status: number, headers: Record<string, string> = {}) => () => new Response(body, { status, headers });

const req = (over: Partial<CompiledRequest> = {}): CompiledRequest => ({
  body: { model: "m", messages: [{ role: "user", content: "hi" }], stream: true },
  toolNames: ["read_file", "write_file"],
  ...over,
});

function provider(profile: DialectProfile, responses: (() => Response)[], seen: Seen[] = [], over: Partial<OpenAICompatOptions> = {}) {
  const sleeps: number[] = [];
  const p = createOpenAICompatProvider(profile, {
    apiKey: FAKE,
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

const run = (prov: ReturnType<typeof provider>["p"], r = req(), signal = new AbortController().signal) =>
  assembleResponse(prov.send(r, signal), { toolNames: r.toolNames });

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-heal-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  writeFileSync(join(root, "b.txt"), "beta");
  return { db: openLog(":memory:"), opts: { mode: "build" as const, projectRoot: root, stateDir } };
}

const loop = (prompt?: string): GraphManifestSpec => ({
  id: "provider-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true }, ...(prompt ? { prompt } : {}) },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

const ok = json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
const MAXTOK = "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.";

describe("self-healing 400 retry", () => {
  test("a rejected max_tokens is renamed and retried once, without backoff", async () => {
    const seen: Seen[] = [];
    const { p, sleeps } = provider(OPENCODE_GO, [text(MAXTOK, 400), ok], seen);
    const r = await run(p, req({ body: { model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 100 } }));
    expect(seen).toHaveLength(2);
    expect(JSON.parse(seen[1]!.body)).toEqual(expect.objectContaining({ max_completion_tokens: 100 }));
    expect("max_tokens" in JSON.parse(seen[1]!.body)).toBe(false);
    expect(r.text).toBe("ok");
    expect(r.error).toBeUndefined();
    expect(r.degraded).toEqual(["max_tokens_field"]);
    expect(sleeps).toEqual([]);
  });

  test("the fix is remembered: the next request goes out fixed and reports nothing", async () => {
    const seen: Seen[] = [];
    const { p } = provider(OPENCODE_GO, [text(MAXTOK, 400), ok, ok], seen);
    const request = req({ body: { model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 100 } });
    await run(p, request);
    const r2 = await run(p, request);
    expect(seen).toHaveLength(3);
    expect(JSON.parse(seen[2]!.body)).toEqual(expect.objectContaining({ max_completion_tokens: 100 }));
    expect("max_tokens" in JSON.parse(seen[2]!.body)).toBe(false);
    expect(r2.degraded).toEqual([]);
  });

  test("a local server rejecting stream_options gets it dropped", async () => {
    const seen: Seen[] = [];
    const { p } = provider(localProfile("http://127.0.0.1:1/v1"), [text('{"error":"Extra inputs are not permitted: stream_options"}', 400), ok], seen, { apiKey: undefined, env: {} });
    const r = await run(p, req({ body: { model: "m", messages: [{ role: "user", content: "hi" }], stream: false, stream_options: { include_usage: true } } }));
    expect("stream_options" in JSON.parse(seen[1]!.body)).toBe(false);
    expect(r.degraded).toEqual(["stream_options"]);
  });

  test("reasoning_effort is dropped when rejected", async () => {
    const seen: Seen[] = [];
    const { p } = provider(OPENCODE_GO, [text("reasoning_effort is not supported when tools are present", 400), ok], seen);
    const r = await run(p, req({ body: { model: "m", messages: [{ role: "user", content: "hi" }], reasoning_effort: "high" } }));
    expect("reasoning_effort" in JSON.parse(seen[1]!.body)).toBe(false);
    expect(r.degraded).toEqual(["reasoning_effort"]);
  });

  test("each cause heals at most once; a repeat of the same 400 is fatal", async () => {
    const seen: Seen[] = [];
    const { p } = provider(OPENCODE_GO, [text(MAXTOK, 400), text(MAXTOK, 400)], seen);
    const r = await run(p, req({ body: { model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 100 } }));
    expect(seen).toHaveLength(2);
    expect(r.error).toMatchObject({ kind: "bad_request", status: 400, fallbackEligible: false });
    expect(r.degraded).toEqual(["max_tokens_field"]);
  });

  test("an unrelated 400 is still fatal after one request", async () => {
    const seen: Seen[] = [];
    const { p } = provider(OPENCODE_GO, [text("bad", 400)], seen);
    const r = await run(p, req({ body: { model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 100 } }));
    expect(seen).toHaveLength(1);
    expect(r.degraded).toEqual([]);
    expect(r.error?.kind).toBe("bad_request");
  });
});

describe("provider.degraded in the log", () => {
  test("a degraded event is logged once, before the turn's model.request", async () => {
    const { db, opts } = setup("degraded");
    const prov = createStubProvider([[{ type: "degraded", cause: "stream_options" }, ...stubTurn({ text: "done" })]]);
    const out = await runGraph(db, "heal", loop(), { ...opts, provider: prov });
    expect(out.status).toBe("succeeded");
    const events = readRun(db, "heal");
    const degraded = events.filter((e) => e.kind === "provider.degraded");
    expect(degraded).toHaveLength(1);
    expect(JSON.parse(degraded[0]!.payload)).toEqual({ nodeId: "loop-1", provider: "stub", cause: "stream_options" });
    const firstRequest = events.findIndex((e) => e.kind === "model.request");
    expect(events.indexOf(degraded[0]!)).toBeLessThan(firstRequest);
  });
});
