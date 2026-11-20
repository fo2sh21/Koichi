import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STATE_DIR_ENV } from "../src/core/app-name.ts";
import { assembleResponse } from "../src/providers/assemble.ts";
import { fallbackEntries } from "../src/runtime/provider-registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("fallbackEntries uses pricingOpts.stateDir", () => {
  test("fallback provider reads cached price catalog from pricingOpts.stateDir instead of defaultStateDir()", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt1-fb-statedir-"));
    dirs.push(base);
    const customStateDir = join(base, "custom-state");
    const homeStateDir = join(base, "home-state");
    mkdirSync(join(customStateDir, "prices"), { recursive: true });
    mkdirSync(homeStateDir, { recursive: true });

    writeFileSync(
      join(customStateDir, "prices", "models-dev.json"),
      JSON.stringify({
        fetchedAtMs: 1_000_000,
        body: {
          deepseek: {
            models: {
              "custom-cached-model": {
                cost: { text: { input: { price: 10 }, output: { price: 20 } } },
              },
            },
          },
        },
      }),
      "utf8",
    );

    const prevState = process.env[STATE_DIR_ENV];
    process.env[STATE_DIR_ENV] = homeStateDir;
    try {
      const entries = fallbackEntries(
        ["deepseek/custom-cached-model"],
        { deepseek: { apiKey: "test-key" } },
        {
          stateDir: customStateDir,
          fetchImpl: (async () =>
            new Response(
              JSON.stringify({
                choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 1_000_000, completion_tokens: 0 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            )) as unknown as typeof fetch,
        },
      );
      const resp = await assembleResponse(
        entries[0]!.provider.send({ body: { model: "custom-cached-model", messages: [] }, toolNames: [] }, new AbortController().signal),
        { toolNames: [] },
      );
      expect(resp.usage?.priceUsd).toBe(10);
      expect(resp.usage?.priceSource).toBe("catalog");
    } finally {
      if (prevState === undefined) delete process.env[STATE_DIR_ENV];
      else process.env[STATE_DIR_ENV] = prevState;
    }
  });
});
