import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile, compilePrefix } from "../src/context/compiler.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { canonicalJson, canonicalJsonCached } from "../src/core/jcs.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
const dbs: ReturnType<typeof openLog>[] = [];

afterAll(() => {
  for (const db of dbs) {
    try {
      db.close();
    } catch {}
  }
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function sampleItems(): TranscriptItem[] {
  return [
    { kind: "user_text", text: "inspect a.txt" },
    { kind: "prior_context", text: "earlier summary" },
    {
      kind: "assistant",
      text: "checking",
      reasoning: [
        { field: "reasoning_content", text: "first thought" },
        { field: "reasoning_content", text: "secret", dropped: "secret" },
        { field: "thinking", text: "other field" },
      ],
      toolCalls: [{ id: "c1", idGenerated: false, name: "read_file", args: { path: "a.txt", extra: { b: 2, a: 1 } } }],
    },
    { kind: "tool_result", toolCallId: "c1", ok: true, content: "<harness-note>ok</harness-note>" },
    { kind: "note", text: "stay focused" },
    { kind: "summary", text: "## Goal\ndone" },
  ];
}

describe("compile and jcs caches", () => {
  test("canonicalJsonCached matches canonicalJson on nested values and reused objects", () => {
    const cache = new WeakMap<object, string>();
    const shared = {
      z: 2,
      a: [1, -3.5, 0, true, false, null, "é😀\n\"\\"],
      drop: undefined,
      nested: { k2: "日本語", k1: undefined, k0: [] },
    };
    const top = { b: shared, a: "first", undef: undefined };
    expect(canonicalJsonCached(top, cache)).toBe(canonicalJson(top));
    expect(cache.get(shared)).toBe(canonicalJson(shared));

    const reused = { list: [shared, { inner: shared }], flag: true, skip: undefined };
    expect(canonicalJsonCached(reused, cache)).toBe(canonicalJson(reused));
  });

  test("compile returns deep-equal bodies across repeated calls and appends", () => {
    const prefix = compilePrefix(defaultRegistry());
    const items = sampleItems();
    const first = compile(prefix, items, { passBack: "none", profile: OPENCODE_GO });
    const second = compile(prefix, items, { passBack: "none", profile: OPENCODE_GO });
    expect(second.body).toEqual(first.body);

    const longer: TranscriptItem[] = [
      ...items,
      {
        kind: "assistant",
        text: "again",
        reasoning: [],
        toolCalls: [{ id: "c2", idGenerated: false, name: "read_file", args: { path: "b.txt" } }],
      },
      { kind: "tool_result", toolCallId: "c2", ok: true, content: "beta" },
    ];
    const cachedLonger = compile(prefix, longer, { passBack: "none", profile: OPENCODE_GO });
    const freshLonger = compile(prefix, structuredClone(longer), { passBack: "none", profile: OPENCODE_GO });
    expect(cachedLonger.body).toEqual(freshLonger.body);
    expect(canonicalJson(cachedLonger.body)).toBe(canonicalJson(freshLonger.body));
  });

  test("compile isolates cached messages by passBack rule", () => {
    const prefix = compilePrefix(defaultRegistry());
    const items = sampleItems();
    const noneReq = compile(prefix, items, { passBack: "none" });
    const reqReq = compile(prefix, items, { passBack: "required" });
    const omitReq = compile(prefix, items, { passBack: "omit-as-run" });

    expect(noneReq.body).toEqual(compile(prefix, structuredClone(items), { passBack: "none" }).body);
    expect(reqReq.body).toEqual(compile(prefix, structuredClone(items), { passBack: "required" }).body);
    expect(omitReq.body).toEqual(compile(prefix, structuredClone(items), { passBack: "omit-as-run" }).body);

    const noneMsgs = noneReq.body.messages as Record<string, unknown>[];
    const reqMsgs = reqReq.body.messages as Record<string, unknown>[];
    expect(noneMsgs[3]!.reasoning_content).toBeUndefined();
    expect(reqMsgs[3]!.reasoning_content).toBe("first thought");
  });

  test("engine run logs identical requestHash values to plain canonicalJson", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-compile-cache-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    for (let i = 0; i < 6; i++) writeFileSync(join(root, `f${i}.txt`), `content-${i}`);

    const db = openLog(":memory:");
    dbs.push(db);
    let turn = 0;
    const provider = createStubProvider(
      () => {
        const idx = turn++;
        if (idx < 6) {
          return stubTurn({
            reasoning: { field: "reasoning_content", text: `step ${idx}` },
            calls: [{ name: "read_file", args: { path: `f${idx}.txt` } }],
            usage: { inputTokens: 10, outputTokens: 5 },
          });
        }
        return stubTurn({ text: "done", usage: { inputTokens: 10, outputTokens: 2 } });
      },
      { passBack: "required" },
    );

    const out = await runGraph(
      db,
      "cache-hash-run",
      buildReActGraph({
        id: "cache-hash-run",
        tier: "plan",
        maxIterations: 10,
        declaredEffectClass: "read",
        planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      }),
      { mode: "build", projectRoot: root, stateDir, approvePlan: true, provider },
    );
    expect(out.status).toBe("succeeded");

    const loggedHashes = readRun(db, "cache-hash-run")
      .filter((e) => e.kind === "model.request")
      .map((e) => (JSON.parse(e.payload) as { requestHash: string }).requestHash);
    const uncachedHashes = provider.requests.map((r) => sha256Hex(canonicalJson(r.body)));
    expect(loggedHashes).toHaveLength(7);
    expect(loggedHashes).toEqual(uncachedHashes);
  });
});
