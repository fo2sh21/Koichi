import { describe, expect, test } from "bun:test";
import { runProbes } from "../../src/calibrate/runner.ts";
import type { Probe, ProbeContext } from "../../src/calibrate/types.ts";
import { createFakeServer } from "./fake-server.ts";

function makeCtx(nowMs = () => 1_700_000_000_000): ProbeContext {
  const server = createFakeServer([]);
  return {
    baseUrl: "http://localhost:11434/v1",
    model: "test-model",
    fetch: server.fetch,
    nowMs,
    timeoutMs: 1000,
  };
}

describe("runProbes", () => {
  test("runs probes sequentially, preserves order, and turns throws into error results", async () => {
    const order: string[] = [];
    const probes: Probe[] = [
      {
        name: "first",
        async run() {
          order.push("first");
          return { status: "pass", observed: { a: 1 } };
        },
      },
      {
        name: "throws-sync",
        run() {
          order.push("throws-sync");
          throw new Error("boom sync");
        },
      },
      {
        name: "throws-async",
        async run() {
          order.push("throws-async");
          throw "boom string";
        },
      },
      {
        name: "last",
        async run() {
          order.push("last");
          return { status: "unsupported", detail: "nope" };
        },
      },
    ];

    const report = await runProbes(makeCtx(() => 1_760_000_000_123), probes);
    expect(order).toEqual(["first", "throws-sync", "throws-async", "last"]);
    expect(Object.keys(report.results)).toEqual(["first", "throws-sync", "throws-async", "last"]);
    expect(report.probedAt).toBe(new Date(1_760_000_000_123).toISOString());
    expect(report.results["first"]).toEqual({ status: "pass", observed: { a: 1 } });
    expect(report.results["throws-sync"]).toEqual({ status: "error", detail: "boom sync" });
    expect(report.results["throws-async"]).toEqual({ status: "error", detail: "boom string" });
    expect(report.results["last"]).toEqual({ status: "unsupported", detail: "nope" });
  });
});
