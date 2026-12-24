import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resolveReviewerConfig } from "../src/gateway/review/index.ts";
import { reviewerRun, type Review } from "./reviewer-run-fixture.ts";

let f: ReturnType<typeof reviewerRun>;
beforeEach(() => { f = reviewerRun(); });
afterEach(() => f.close());

const allow = { verdict: "allow", reason: "fine" };
const read = (answers: Review[], over = {}) => f.run("r", [[{ name: "read_file", args: { path: f.note } }]], answers, over);
const asked = () => f.reviews.map((r) => r.model);
const logged = () => f.payloads("r", "approval.reviewed");

describe("a reviewer that fails to answer", () => {
  test("is asked once more, and the run carries on", async () => {
    const out = await read(["not json", allow]);
    expect(out.status).toBe("succeeded");
    expect(asked()).toEqual(["stub/main", "stub/main"]);
    expect(logged()).toHaveLength(1);
    expect(logged()[0]).toMatchObject({ verdict: "allow", tokensIn: 6, tokensOut: 4 });
  });

  test("twice hands over to the run's own model when the reviewer has its own", async () => {
    await read([new Error("down"), "not json", allow], { reviewer: { model: "stub/small" } });
    expect(asked()).toEqual(["stub/small", "stub/small", "stub/main"]);
    expect(logged()[0]).toMatchObject({ verdict: "allow", reviewerModel: "stub/main" });
  });

  test("uses the configured second model", async () => {
    await read(["no", "no", allow], { reviewer: { fallbackModel: "stub/second" } });
    expect(asked()).toEqual(["stub/main", "stub/main", "stub/second"]);
  });

  test("every time ends in a hold, never an allow", async () => {
    const out = await read([new Error("down")], { reviewer: { fallbackModel: "stub/second" } });
    expect(asked()).toHaveLength(3);
    expect(out.status).toBe("paused");
    expect(logged()[0]).toMatchObject({ verdict: "ask", reason: "reviewer-unavailable" });
  });

  test("is not asked again once the run is stopped", async () => {
    const stop = new AbortController();
    const answers = [new Error("down")];
    Object.defineProperty(answers, 0, { get: () => (stop.abort(), new Error("down")) });
    await read(answers, { signal: stop.signal });
    expect(asked()).toHaveLength(1);
  });

  test("a bad second model name is a config error", () => {
    expect(() => resolveReviewerConfig({ fallbackModel: "" })).toThrow("reviewer.fallbackModel");
    expect(resolveReviewerConfig({ fallbackModel: "a/b" })).toEqual({ fallbackModel: "a/b" });
  });
});
