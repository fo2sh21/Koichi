import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check, type CheckOptions } from "../src/gateway/chain.ts";
import { mergePermissions } from "../src/gateway/permissions/config.ts";
import { DEFAULT_TABLE } from "../src/gateway/permissions/table.ts";
import { reviewerMayAnswer, runReviewer } from "../src/gateway/review/index.ts";
import { stubTurn } from "../src/providers/stub.ts";
import type { Provider } from "../src/providers/types.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const registry = defaultRegistry();

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-smartmore-")));
  dirs.push(base);
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "a.txt"), "a");
  const outside = join(base, "outside");
  mkdirSync(outside, { recursive: true });
  return { root, outside, stateDir: join(base, "state") };
}

function smartOpts(root: string, stateDir: string, over?: Partial<CheckOptions>): CheckOptions {
  return { mode: "build", smart: true, projectRoot: root, stateDir, registry, ...over };
}

function provider(reply: () => AsyncGenerator<never> | string, onCall?: () => void): Provider {
  return {
    id: "stub",
    capabilities: { streaming: false, streamingToolCalls: false, passBack: "none" },
    async *send(_req, signal) {
      onCall?.();
      const r = reply();
      if (typeof r !== "string") {
        await new Promise((res, rej) => signal?.addEventListener("abort", () => rej(new Error("aborted"))));
        return;
      }
      for (const e of stubTurn({ text: r, usage: { inputTokens: 3, outputTokens: 2 } })) yield e;
    },
  };
}

const reviewInput = (db: ReturnType<typeof openLog>, p: Provider, verdict: ReturnType<typeof check>, over?: object) => ({
  db, runId: "run-1", sessionId: "sess-1", provider: p, model: "stub/model",
  verdict, tool: "run_cmd", args: { command: "curl https://example.invalid" }, todo: [], nodeId: "n1",
  proposalEventId: 1 as number | undefined, ...over,
});

describe("smart: which asks reach the reviewer", () => {
  test("an outside write is an ask cell, never reviewed", () => {
    const { root, outside, stateDir } = setup();
    const v = check("write_file", { path: join(outside, "x.txt"), content: "x" }, smartOpts(root, stateDir, { outsideRootPolicy: { allowedRoots: [outside] } }));
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("outside_root");
    expect(reviewerMayAnswer(v)).toBe(false);
  });

  test("a policy-file write in smart is never reviewed", () => {
    const { root, stateDir } = setup();
    const v = check("write_file", { path: ".koichi/policy.json", content: "{}" }, smartOpts(root, stateDir));
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("policy_file");
    expect(reviewerMayAnswer(v)).toBe(false);
  });

  test("a curl is reviewed in smart", () => {
    const { root, stateDir } = setup();
    const v = check("run_cmd", { command: "curl https://example.invalid" }, smartOpts(root, stateDir));
    expect(reviewerMayAnswer(v)).toBe(true);
  });

  test("allow-all satisfies a review call before any reviewer", () => {
    const { root, stateDir } = setup();
    const db = openLog(":memory:");
    startRun(db, "r");
    const v = check("run_cmd", { command: "curl https://example.invalid" }, smartOpts(root, stateDir, { db, runId: "r", approvalsAllow: ["network_call"] }));
    expect(v.verdict).toBe("allow");
    expect(reviewerMayAnswer(v)).toBe(false);
  });

  test("build.network=review reviews a curl in build mode", () => {
    const { root, stateDir } = setup();
    const merged = mergePermissions(DEFAULT_TABLE, { build: { network: "review" } }, undefined);
    const v = check("run_cmd", { command: "curl https://example.invalid" }, { mode: "build", projectRoot: root, stateDir, registry, permissions: merged });
    expect(v.permission?.value).toBe("review");
    expect(reviewerMayAnswer(v)).toBe(true);
  });
});

describe("table decisions and turn plan envelopes", () => {
  const env = { allowedTools: ["run_cmd"], maxEffectClass: "process_spawn" as const, allowOutsideRoot: false };
  const curl = { command: "curl https://example.invalid" };

  test("a kernel-approved turn envelope doesn't hide a review call", () => {
    const { root, stateDir } = setup();
    const v = check("run_cmd", curl, smartOpts(root, stateDir, { planEnvelope: env }));
    expect(v.askScope).not.toBe("amendment");
    expect(reviewerMayAnswer(v)).toBe(true);
  });

  test("a human-approved plan keeps its amendment ask", () => {
    const { root, stateDir } = setup();
    const v = check("run_cmd", curl, smartOpts(root, stateDir, { planEnvelope: env, planHumanApproved: true }));
    expect(v.askScope).toBe("amendment");
    expect(reviewerMayAnswer(v)).toBe(false);
  });

  test("build.network=allow allows a curl under a kernel-approved turn envelope", () => {
    const { root, stateDir } = setup();
    const merged = mergePermissions(DEFAULT_TABLE, { build: { network: "allow" } }, undefined);
    const v = check("run_cmd", curl, { mode: "build", projectRoot: root, stateDir, registry, permissions: merged, planEnvelope: env });
    expect(v.verdict).toBe("allow");
  });

  test("build with no config still asks for a curl under the envelope", () => {
    const { root, stateDir } = setup();
    const v = check("run_cmd", curl, { mode: "build", projectRoot: root, stateDir, registry, planEnvelope: env });
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("amendment");
  });
});

describe("smart: reviewer fails closed", () => {
  const reviewVerdict = () => {
    const { root, stateDir } = setup();
    return check("run_cmd", { command: "curl https://example.invalid" }, smartOpts(root, stateDir));
  };

  test("a timeout asks reviewer-unavailable and is not cached", async () => {
    const db = openLog(":memory:");
    startRun(db, "run-1");
    let calls = 0;
    const hang = provider(() => (async function* () {})() as AsyncGenerator<never>, () => calls++);
    const out = await runReviewer({ ...reviewInput(db, hang, reviewVerdict()), reviewer: { timeoutMs: 50 } });
    expect(out.verdict).toBe("ask");
    expect(out.reason).toBe("reviewer-unavailable");
    const ok = provider(() => `{"verdict":"allow","reason":"docs fetch"}`, () => calls++);
    const again = await runReviewer(reviewInput(db, ok, reviewVerdict()));
    expect(again.verdict).toBe("allow");
    expect(calls).toBe(2);
  });

  test("a transport error asks reviewer-unavailable", async () => {
    const db = openLog(":memory:");
    startRun(db, "run-1");
    const broken: Provider = {
      id: "stub",
      capabilities: { streaming: false, streamingToolCalls: false, passBack: "none" },
      async *send() {
        throw new Error("connection refused");
      },
    };
    const out = await runReviewer(reviewInput(db, broken, reviewVerdict()));
    expect(out.verdict).toBe("ask");
    expect(out.reason).toBe("reviewer-unavailable");
  });

  test("an empty reply asks reviewer-unavailable", async () => {
    const db = openLog(":memory:");
    startRun(db, "run-1");
    const out = await runReviewer(reviewInput(db, provider(() => ""), reviewVerdict()));
    expect(out.verdict).toBe("ask");
  });

  test("reordered arg keys hit the cache; changed args miss", async () => {
    const db = openLog(":memory:");
    startRun(db, "run-1");
    let calls = 0;
    const ok = provider(() => `{"verdict":"allow","reason":"fine"}`, () => calls++);
    const v = reviewVerdict();
    await runReviewer({ ...reviewInput(db, ok, v), tool: "write_file", args: { a: 1, b: 2 } });
    await runReviewer({ ...reviewInput(db, ok, v), tool: "write_file", args: { b: 2, a: 1 } });
    expect(calls).toBe(1);
    await runReviewer({ ...reviewInput(db, ok, v), tool: "write_file", args: { a: 1, b: 3 } });
    expect(calls).toBe(2);
  });

  test("the reviewer allow carries no human approval", async () => {
    const db = openLog(":memory:");
    startRun(db, "run-1");
    const out = await runReviewer(reviewInput(db, provider(() => `{"verdict":"allow","reason":"fine"}`), reviewVerdict()));
    expect(out.verdict).toBe("allow");
    expect(out.autoApprovedBy).toBe("reviewer");
    const actors = db.query("SELECT actor FROM events WHERE kind = 'approval.reviewed'").all() as { actor: string }[];
    expect(actors.map((a) => a.actor)).toEqual(["kernel"]);
    expect(db.query("SELECT count(*) n FROM events WHERE kind = 'approval.answered'").get()).toEqual({ n: 0 });
  });
});
