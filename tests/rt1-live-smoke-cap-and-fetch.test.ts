import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLiveSmoke } from "../scripts/live-smoke.ts";
import { readSpendFile } from "../scripts/live-smoke-report.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function freshDir(prefix: string) {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const stateDir = join(base, "state");
  mkdirSync(stateDir, { recursive: true });
  return { base, stateDir };
}

describe("live-smoke spend cap and state", () => {
  test("does not fetch price catalog when spend cap is already reached", async () => {
    const { stateDir } = freshDir("rt-d-smoke-fetch-");
    writeFileSync(join(stateDir, "live-spend.json"), JSON.stringify({ totalUsd: 2.0, runs: [] }), "utf8");

    const prevDisable = process.env.HARNESS_DISABLE_PRICE_FETCH;
    delete process.env.HARNESS_DISABLE_PRICE_FETCH;
    try {
      let injectedCalled = 0;
      const res = await runLiveSmoke({
        stateDir,
        capUsd: 2.0,
        env: { HARNESS_LIVE: "1", OPENCODE_GO_API_KEY: "test-key" },
        fetchImpl: (async () => {
          injectedCalled++;
          return new Response("{}", { status: 500 });
        }) as unknown as typeof fetch,
        writeErr: () => {},
        writeOut: () => {},
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(res.exitCode).toBe(3);
      expect(injectedCalled).toBe(0);
    } finally {
      if (prevDisable !== undefined) process.env.HARNESS_DISABLE_PRICE_FETCH = prevDisable;
    }
  });

  test("readSpendFile rejects negative or non-numeric totalUsd instead of resetting to 0", async () => {
    const { stateDir } = freshDir("rt-d-spend-");
    const p1 = join(stateDir, "spend1.json");
    writeFileSync(p1, JSON.stringify({ totalUsd: "2.50", runs: [] }), "utf8");
    expect(() => readSpendFile(p1)).toThrow();

    const p2 = join(stateDir, "spend2.json");
    writeFileSync(p2, JSON.stringify({ totalUsd: -5, runs: [] }), "utf8");
    expect(() => readSpendFile(p2)).toThrow();

    writeFileSync(join(stateDir, "live-spend.json"), JSON.stringify({ totalUsd: -5, runs: [] }), "utf8");
    const res = await runLiveSmoke({
      stateDir,
      capUsd: 2.0,
      env: { HARNESS_LIVE: "1", OPENCODE_GO_API_KEY: "test-key" },
      fetchImpl: (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch,
      writeErr: () => {},
      writeOut: () => {},
    });
    expect(res.exitCode).toBe(2);
    expect(res.message).toBeTruthy();
  });
});
