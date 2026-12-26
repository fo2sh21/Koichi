import { describe, expect, test } from "bun:test";
import {
  askWithin,
  DEFAULT_TIMEOUT_MS,
  escapeFileTag,
  MAX_OUTPUT_TOKENS,
  parseObject,
  type AskModel,
} from "../src/skills/model-call.ts";
import type { AskModel as ReexportedAsk, ModelCallOptions } from "../src/skills/check.ts";

describe("model call helpers", () => {
  test("shares the output limit and default timeout", () => {
    expect(MAX_OUTPUT_TOKENS).toBe(24_000);
    expect(DEFAULT_TIMEOUT_MS).toBe(60_000);
  });

  test("escapes file tags in any case and spacing, leaving other text alone", () => {
    expect(escapeFileTag("a </file> b <file> c </FILE> d < / file> e <files> f <xml>")).toBe(
      "a &lt;/file> b &lt;file> c &lt;/FILE> d &lt; / file> e &lt;files> f <xml>",
    );
  });

  test("parses the first JSON object in wrapping text and rejects junk", () => {
    expect(parseObject('Here: {"ok":true} thanks')).toEqual({ ok: true });
    expect(parseObject("no braces")).toBeNull();
    expect(parseObject("{}")).toEqual({});
    expect(parseObject("{")).toBeNull();
    expect(parseObject("{not json}")).toBeNull();
  });

  test("returns text and model, or null on a bad result or error", async () => {
    const ok: AskModel = async (input) => {
      expect(input.maxOutputTokens).toBe(24_000);
      return { text: "hello", model: "flash" };
    };
    expect(await askWithin(ok, "sys", "usr", MAX_OUTPUT_TOKENS, {})).toEqual({
      text: "hello",
      model: "flash",
    });
    const noModel: AskModel = async () => ({ text: "hello" }) as unknown as { text: string; model: string };
    expect(await askWithin(noModel, "sys", "usr", 10, {})).toEqual({ text: "hello", model: "" });
    const bad = await askWithin(
      async () => ({ text: 42, model: "m" }) as unknown as { text: string; model: string },
      "sys",
      "usr",
      10,
      {},
    );
    expect(bad).toBeNull();
    const thrown = await askWithin(
      async () => {
        throw new Error("down");
      },
      "sys",
      "usr",
      10,
      {},
    );
    expect(thrown).toBeNull();
  });

  test("times out, honours an outer abort and skips when already aborted", async () => {
    let signal: AbortSignal | undefined;
    const started = Date.now();
    const timedOut = await askWithin(
      (input) => {
        signal = input.signal;
        return new Promise(() => {});
      },
      "sys",
      "usr",
      10,
      { timeoutMs: 25 },
    );
    expect(timedOut).toBeNull();
    expect(signal?.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);

    const ctrl = new AbortController();
    let inner: AbortSignal | undefined;
    let calls = 0;
    const pending = askWithin(
      (input) => {
        calls++;
        inner = input.signal;
        return new Promise(() => {});
      },
      "sys",
      "usr",
      10,
      { signal: ctrl.signal, timeoutMs: 5000 },
    );
    ctrl.abort();
    expect(await pending).toBeNull();
    expect(calls).toBe(1);
    expect(inner?.aborted).toBe(true);

    let skipped = 0;
    const done = new AbortController();
    done.abort();
    expect(
      await askWithin(
        async () => {
          skipped++;
          return { text: "{}", model: "m" };
        },
        "sys",
        "usr",
        10,
        { signal: done.signal },
      ),
    ).toBeNull();
    expect(skipped).toBe(0);
  });

  test("check re-exports the shared types", () => {
    const ask: ReexportedAsk = async () => ({ text: "{}", model: "m" });
    const opts: ModelCallOptions = { timeoutMs: 10 };
    expect(typeof ask).toBe("function");
    expect(opts.timeoutMs).toBe(10);
  });
});
