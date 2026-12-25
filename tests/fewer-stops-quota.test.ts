import { afterEach, beforeEach, expect, test } from "bun:test";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import type { QuotaGate, QuotaWindow } from "../src/providers/quota-types.ts";
import { reviewerRun } from "./reviewer-run-fixture.ts";

const permissions = effectivePermissions({ reviewer: { fewerStops: true } }, undefined);
let f: ReturnType<typeof reviewerRun>;
beforeEach(() => { f = reviewerRun(); });
afterEach(() => f.close());

const window = (id: string, resetsAt: string | null): QuotaWindow => ({ id, percent: 95, resetsAt, limited: false, confidence: "reported" });
const gate = (windows: QuotaWindow[], free = 1): QuotaGate => {
  let reads = 0;
  return {
    stopAtPercent: 90, minBalance: 0, everyTurns: 1,
    sources: [{ provider: "opencode-go", read: async () => ({ source: "opencode-go", fetchedAtMs: 1, windows: reads++ < free ? [] : windows }) }],
  } as QuotaGate;
};
const pause = async (runId: string, windows: QuotaWindow[]) =>
  expect(await f.run(runId, [[{ name: "list_dir", args: { path: "." } }]], [], { quota: gate(windows), permissions })).toMatchObject({ pauseReason: "budget_threshold" });

test("the quota pause says when it can go on", async () => {
  const early = "2030-01-01T00:00:00Z";
  const late = "2030-01-02T00:00:00Z";
  await pause("reset", [window("rolling", early), window("weekly", late)]);
  expect(f.payloads("reset", "run.paused").at(-1)).toMatchObject({ resetsAt: late });
  await pause("unknown", [window("rolling", early), window("weekly", null)]);
  expect(f.payloads("unknown", "run.paused").at(-1)!.resetsAt).toBeUndefined();
});

test("with several sources the first one back is enough, and an empty balance adds no time", async () => {
  const soon = "2030-01-01T00:00:00Z";
  const later = "2030-01-02T00:00:00Z";
  const source = (provider: string, over: object) => ({ provider, read: async () => ({ source: provider, fetchedAtMs: 1, windows: [], ...over }) });
  const pausedAt = async (runId: string, second: object) => {
    const quota = { stopAtPercent: 90, minBalance: 0, everyTurns: 1, sources: [source("one", { windows: [window("rolling", later)] }), source("two", second)] } as unknown as QuotaGate;
    expect(await f.run(runId, [], [], { quota, permissions })).toMatchObject({ pauseReason: "budget_threshold" });
    return f.payloads(runId, "run.paused").at(-1)!.resetsAt;
  };
  expect(await pausedAt("both", { windows: [window("rolling", soon)] })).toBe(soon);
  expect(await pausedAt("empty", { balances: [{ currency: "USD", amount: 0, available: true }] })).toBe(later);
});
