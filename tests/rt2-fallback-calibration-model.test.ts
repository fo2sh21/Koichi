import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeCalibratedProfile } from "../src/calibrate/profile-store.ts";
import { assembleResponse } from "../src/providers/assemble.ts";
import { DEEPSEEK } from "../src/providers/profiles.ts";
import { fallbackEntries } from "../src/runtime/provider-registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("rt2: fallbackEntries leaks pricingOpts.model into unpinned fallback providers", () => {
  test("unpinned fallback spec resolves its own calibrated profile instead of looking up pricingOpts.model", async () => {
    const base = mkdtempSync(join(tmpdir(), "r2-b-fbcal-"));
    dirs.push(base);
    const stateDir = join(base, "state");
    mkdirSync(stateDir, { recursive: true });

    // Save a calibrated profile for deepseek/deepseek-flash (the default model for unpinned "deepseek")
    // that sets cachedInsideInput: false.
    writeCalibratedProfile(stateDir, "deepseek", "deepseek-flash", {
      baseUrl: DEEPSEEK.baseUrl,
      probedAt: "2026-11-20T00:00:00Z",
      fields: { cachedInsideInput: false },
      observed: {},
      results: {},
    });

    const entries = fallbackEntries(
      ["deepseek"],
      { deepseek: { apiKey: ["test", "key"].join("-") } },
      {
        stateDir,
        model: "primary-other-model",
        writeErr: () => {},
        pricing: {
          models: {
            "deepseek/deepseek-flash": { input: 10, cacheRead: 1, output: 20 },
          },
        },
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 1_000_000, completion_tokens: 0, prompt_cache_hit_tokens: 500_000 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as unknown as typeof fetch,
      },
    );

    expect(entries[0]!.model).toBe("deepseek-flash");
    const resp = await assembleResponse(
      entries[0]!.provider.send(
        { body: { model: entries[0]!.model, messages: [] }, toolNames: [] },
        new AbortController().signal,
      ),
      { toolNames: [] },
    );
    // With calibrated cachedInsideInput: false, 1M uncached input ($10) + 0.5M cacheRead ($0.5) = $10.5.
    // Because pricingOpts.model ("primary-other-model") leaked into resolveNamedProvider, the calibrated
    // profile for deepseek/deepseek-flash was skipped and cachedInsideInput remained true ($5.5).
    expect(resp.usage?.priceUsd).toBeCloseTo(10.5, 12);
  });
});
