import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { OPENCODE_GO, localProfile } from "../src/providers/profiles.ts";
import { defaultRegistry, wireSchema } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-go-${process.pid}-${name}-${Date.now()}`);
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

const read = (path: string) => stubTurn({ calls: [{ name: "read_file", args: { path } }] });

const seeded = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;
  return seed / 2 ** 31;
};

describe("OpenCode Go session and defaults", () => {
  test("every request of a run carries the same opaque session header, logged on model.request", async () => {
    const { db, opts } = setup("sess");
    const provider = createStubProvider([read("a.txt"), read("b.txt"), stubTurn({ text: "done" })]);
    const out = await runGraph(db, "go-sess", loop(), { ...opts, provider, profile: OPENCODE_GO, random: seeded(7) });
    expect(out.status).toBe("succeeded");
    const headers = provider.requests.map((r) => r.headers?.["x-opencode-session"]);
    expect(headers).toHaveLength(3);
    for (const h of headers) expect(h).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(headers).size).toBe(1);
    expect(headers[0]).not.toContain("go-sess");
    const payloads = readRun(db, "go-sess").filter((e) => e.kind === "model.request").map((e) => JSON.parse(e.payload));
    expect(payloads).toHaveLength(3);
    for (const p of payloads) expect(p.sessionId).toBe(headers[0]);
  });

  test("a resume reuses the pinned session id", async () => {
    const { db, opts } = setup("resume");
    const first = createStubProvider([read("a.txt"), read("a.txt"), read("a.txt")]);
    const p = await runGraph(db, "go-resume", loop(), { ...opts, maxSteps: 2, repeatedCallWarn: 99, repeatedCallPause: 99, provider: first, profile: OPENCODE_GO, random: seeded(7) });
    expect(p.pauseReason).toBe("budget_threshold");
    const second = createStubProvider([stubTurn({ text: "done" })]);
    const r = await resumeGraph(db, "go-resume", { ...opts, budgetGrant: { grantSteps: 5 }, provider: second, profile: OPENCODE_GO, random: seeded(99) });
    expect(r.status).toBe("succeeded");
    expect(second.requests[0]?.headers?.["x-opencode-session"]).toBe(first.requests[0]?.headers?.["x-opencode-session"]);
  });

  test("no session header and no sessionId without a session-header profile", async () => {
    const a = setup("nohdr-local");
    const providerA = createStubProvider([stubTurn({ text: "done" })]);
    await runGraph(a.db, "go-nohdr-local", loop(), { ...a.opts, provider: providerA, profile: localProfile("http://127.0.0.1:1/v1") });
    expect(providerA.requests[0]?.headers?.["x-opencode-session"]).toBeUndefined();
    for (const e of readRun(a.db, "go-nohdr-local").filter((e) => e.kind === "model.request")) {
      expect("sessionId" in (JSON.parse(e.payload) as Record<string, unknown>)).toBe(false);
    }
    const b = setup("nohdr-none");
    const providerB = createStubProvider([stubTurn({ text: "done" })]);
    await runGraph(b.db, "go-nohdr-none", loop(), { ...b.opts, provider: providerB });
    expect(providerB.requests[0]?.headers?.["x-opencode-session"]).toBeUndefined();
    for (const e of readRun(b.db, "go-nohdr-none").filter((e) => e.kind === "model.request")) {
      expect("sessionId" in (JSON.parse(e.payload) as Record<string, unknown>)).toBe(false);
    }
  });

  test("write_file still exposes its CAS parameters on the wire", () => {
    const s = wireSchema(defaultRegistry().byName.write_file!).properties as Record<string, unknown>;
    expect(s.expectedSha256).toEqual({ type: "string" });
    expect(s.expectedMtimeMs).toEqual({ type: "number" });
    expect(s.mode).toEqual({ type: "string", enum: ["overwrite", "create_only"] });
  });
});
