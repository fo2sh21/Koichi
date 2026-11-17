import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { canonicalJson } from "../src/core/jcs.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { assembleResponse } from "../src/providers/assemble.ts";
import { createFallbackProvider } from "../src/providers/fallback.ts";
import { createStubProvider, stubTurn, type StubScript } from "../src/providers/stub.ts";
import type { CompiledRequest, ProviderCapabilities, ProviderErrorKind, StreamEvent } from "../src/providers/types.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-fallback-${process.pid}-${name}-${Date.now()}`);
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

const named = (id: string, script: StubScript, caps?: Partial<ProviderCapabilities>) => ({ ...createStubProvider(script, caps), id });
const err = (kind: ProviderErrorKind, fallbackEligible: boolean, status?: number): StreamEvent[] => [
  { type: "error", kind, message: kind, fallbackEligible, attempts: 1, ...(status !== undefined ? { status } : {}) },
];
const req: CompiledRequest = { body: { model: "primary-model", messages: [{ role: "user", content: "hi" }] }, toolNames: [] };
const run = (p: ReturnType<typeof createFallbackProvider>) => assembleResponse(p.send(req, new AbortController().signal), { toolNames: [] });

describe("fallback chain", () => {
  test("an eligible error before any content falls back to the next entry with its model", async () => {
    const a = named("a", [err("server", true, 503)]);
    const b = named("b", [stubTurn({ text: "ok" })]);
    const r = await run(createFallbackProvider([{ provider: a }, { provider: b, model: "backup-model" }]));
    expect(r.text).toBe("ok");
    expect(r.error).toBeUndefined();
    expect(r.fallbacks).toEqual([{ from: "a", to: "b", model: "backup-model", kind: "server", status: 503 }]);
    expect(a.requests[0]).toBe(req);
    expect(b.requests[0]!.body).toEqual({ ...req.body, model: "backup-model" });
    expect(req.body.model).toBe("primary-model");
  });

  test("a primary that succeeds never touches the fallback", async () => {
    const a = named("a", [stubTurn({ text: "ok" })]);
    const b = named("b", []);
    const r = await run(createFallbackProvider([{ provider: a }, { provider: b }]));
    expect(b.requests.length).toBe(0);
    expect(r.fallbacks).toEqual([]);
    expect(r.text).toBe("ok");
  });

  test("a non-eligible error does not fall back", async () => {
    const a = named("a", [err("auth", false, 401)]);
    const b = named("b", []);
    const r = await run(createFallbackProvider([{ provider: a }, { provider: b }]));
    expect(b.requests.length).toBe(0);
    expect(r.error?.kind).toBe("auth");
    expect(r.fallbacks).toEqual([]);
  });

  test("an aborted request does not fall back", async () => {
    const a = named("a", [err("aborted", false)]);
    const b = named("b", []);
    const r = await run(createFallbackProvider([{ provider: a }, { provider: b }]));
    expect(b.requests.length).toBe(0);
    expect(r.error?.kind).toBe("aborted");
  });

  test("when every entry fails, the last error is returned", async () => {
    const a = named("a", [err("server", true, 503)]);
    const b = named("b", [err("network", true)]);
    const c = named("c", [err("rate_limited", true, 429)]);
    const r = await run(createFallbackProvider([{ provider: a }, { provider: b }, { provider: c }]));
    expect(r.error).toMatchObject({ kind: "rate_limited", status: 429 });
    expect(r.fallbacks.map((f) => f.to)).toEqual(["b", "c"]);
  });

  test("an error after content does not fall back", async () => {
    const a = named("a", [[{ type: "text", delta: "par" }, ...err("network", true)]]);
    const b = named("b", []);
    const r = await run(createFallbackProvider([{ provider: a }, { provider: b }]));
    expect(b.requests.length).toBe(0);
    expect(r.error?.kind).toBe("network");
    expect(r.fallbacks).toEqual([]);
  });

  test("a degraded event does not block a fallback", async () => {
    const a = named("a", [[{ type: "degraded", cause: "stream_options" }, ...err("server", true, 500)]]);
    const b = named("b", [stubTurn({ text: "ok" })]);
    const r = await run(createFallbackProvider([{ provider: a }, { provider: b }]));
    expect(r.text).toBe("ok");
    expect(r.degraded).toEqual(["stream_options"]);
    expect(r.fallbacks.length).toBe(1);
  });

  test("without a model override the fallback gets the same request object", async () => {
    const a = named("a", [err("server", true, 500)]);
    const b = named("b", [stubTurn({ text: "ok" })]);
    const r = await run(createFallbackProvider([{ provider: a }, { provider: b }]));
    expect(b.requests[0]).toBe(req);
    expect("model" in r.fallbacks[0]!).toBe(false);
  });

  test("the chain refuses entries it cannot serve with one compiled body", () => {
    expect(() => createFallbackProvider([])).toThrow();
    expect(() => createFallbackProvider([{ provider: named("a", []), model: "x" }])).toThrow();
    expect(() => createFallbackProvider([{ provider: named("a", [], { passBack: "required" }) }, { provider: named("b", []) }])).toThrow();
    expect(() => createFallbackProvider([{ provider: named("a", []) }, { provider: named("b", [], { passBack: "required" }) }])).toThrow();
    expect(() => createFallbackProvider([{ provider: named("a", []) }, { provider: named("b", [], { passBack: "omit-as-run" }) }])).not.toThrow();
  });
});

describe("provider.fallback in the log", () => {
  test("a fallback is logged before model.request, which names the provider, model and body that answered", async () => {
    const { db, opts } = setup("log");
    const a = named("a", [err("server", true, 503)]);
    const b = named("b", [stubTurn({ text: "done" })]);
    const provider = createFallbackProvider([{ provider: a }, { provider: b, model: "backup-model" }]);
    const out = await runGraph(db, "fb", loop(), { ...opts, provider });
    expect(out.status).toBe("succeeded");
    const events = readRun(db, "fb");
    const fallbacks = events.filter((e) => e.kind === "provider.fallback");
    expect(fallbacks.length).toBe(1);
    expect(JSON.parse(fallbacks[0]!.payload)).toEqual({ nodeId: "loop-1", from: "a", to: "b", model: "backup-model", kind: "server", status: 503 });
    const fallbackIndex = events.indexOf(fallbacks[0]!);
    const firstRequestIndex = events.findIndex((e) => e.kind === "model.request");
    expect(fallbackIndex).toBeLessThan(firstRequestIndex);
    const firstRequest = events.find((e) => e.kind === "model.request")!;
    const payload = JSON.parse(firstRequest.payload);
    expect(payload.provider).toBe("b");
    expect(payload.model).toBe("backup-model");
    expect(payload.requestHash).toBe(sha256Hex(canonicalJson(b.requests[0]!.body)));
  });
});
