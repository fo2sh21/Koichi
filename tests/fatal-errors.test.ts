import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { ProviderErrorKind, StreamEvent } from "../src/providers/types.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-fatal-${process.pid}-${name}-${Date.now()}`);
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

const err = (kind: ProviderErrorKind, status?: number, fallbackEligible = false): StreamEvent[] => [
  { type: "error", kind, message: `${kind} failure`, fallbackEligible, attempts: 1, ...(status !== undefined ? { status } : {}) },
];
const autoLoop = (): GraphManifestSpec => ({ ...loop(), id: "provider-loop-auto", tier: "auto" });

describe("fatal provider errors", () => {
  test("a fatal error pauses at once with provider_error, after one request and no retry", async () => {
    const cases: Array<[ProviderErrorKind, number | undefined]> = [
      ["missing_key", undefined],
      ["auth", 401],
      ["spend_limit", 402],
      ["bad_request", 400],
      ["unsupported", 404],
    ];
    for (const [kind, status] of cases) {
      const { db, opts } = setup(kind);
      const provider = createStubProvider([err(kind, status)]);
      const out = await runGraph(db, `fatal-${kind}`, loop(), { ...opts, provider });
      expect(out.status).toBe("paused");
      expect(out.pauseReason).toBe("provider_error");
      expect(provider.requests.length).toBe(1);
      expect(readRun(db, `fatal-${kind}`).some((e) => e.kind === "loop.warn")).toBe(false);
    }
  });

  test("a rate limit with a long Retry-After pauses with provider_error instead of retrying into the watchdog", async () => {
    const { db, opts } = setup("long-429");
    const longWait: StreamEvent[] = [{ type: "error", kind: "rate_limited", status: 429, message: "rate limited", fallbackEligible: true, attempts: 1, retryAfterMs: 27_970_000 }];
    const provider = createStubProvider([longWait, stubTurn({ text: "done" })]);
    const out = await runGraph(db, "fatal-long-429", loop(), { ...opts, provider });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("provider_error");
    expect(provider.requests.length).toBe(1);
  });

  test("a transient error is still retried by the kernel", async () => {
    const { db, opts } = setup("transient");
    const provider = createStubProvider([err("server", 503, true), stubTurn({ text: "done" })]);
    const out = await runGraph(db, "fatal-transient", loop(), { ...opts, provider });
    expect(out.status).toBe("succeeded");
    expect(provider.requests.length).toBe(2);
    expect(readRun(db, "fatal-transient").filter((e) => e.kind === "loop.warn").length).toBe(1);
  });

  test("a malformed response is still retried by the kernel", async () => {
    const { db, opts } = setup("malformed");
    const provider = createStubProvider([err("malformed_response"), stubTurn({ text: "done" })]);
    const out = await runGraph(db, "fatal-malformed", loop(), { ...opts, provider });
    expect(out.status).toBe("succeeded");
    expect(provider.requests.length).toBe(2);
    expect(readRun(db, "fatal-malformed").filter((e) => e.kind === "loop.warn").length).toBe(1);
  });

  test("after fixing the config, a plain resume continues the same run", async () => {
    const { db, opts } = setup("resume");
    const first = createStubProvider([err("auth", 401)]);
    const out = await runGraph(db, "fatal-resume", loop(), { ...opts, provider: first });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("provider_error");
    const resumed = await resumeGraph(db, "fatal-resume", { ...opts, provider: createStubProvider([stubTurn({ text: "done" })]) });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.state.finalAnswer).toBe("done");
    expect(readRun(db, "fatal-resume").some((e) => e.kind === "run.failed")).toBe(false);
  });

  test("in the auto tier a fatal error fails the run", async () => {
    const { db, opts } = setup("auto");
    const provider = createStubProvider([err("auth", 401)]);
    const out = await runGraph(db, "fatal-auto", autoLoop(), { ...opts, provider });
    expect(out.status).toBe("failed");
    expect(out.reason).toBe("provider_error");
    const failed = readRun(db, "fatal-auto").find((e) => e.kind === "run.failed")!;
    expect(JSON.parse(failed.payload).subReason).toBe("auth");
  });
});
