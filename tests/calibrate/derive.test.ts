import { describe, expect, test } from "bun:test";
import { deriveProfile } from "../../src/calibrate/derive.ts";
import type { CalibrationReport } from "../../src/calibrate/types.ts";

describe("deriveProfile", () => {
  test("sets calibrated fields only from clear pass results and merges all observed maps", () => {
    const report: CalibrationReport = {
      probedAt: "2026-11-19T00:00:00.000Z",
      results: {
        "max-tokens": {
          status: "pass",
          observed: { maxTokensField: "max_completion_tokens", extra: "kept" },
        },
        streaming: {
          status: "pass",
          observed: { streaming: true, streamingToolCalls: false },
        },
        usage: {
          status: "pass",
          observed: { includeUsage: true, cachedInsideInput: false },
        },
      },
    };

    const derived = deriveProfile(report);
    expect(derived.fields).toEqual({
      maxTokensField: "max_completion_tokens",
      streaming: true,
      streamingToolCalls: false,
      includeUsage: true,
      cachedInsideInput: false,
    });
    expect(derived.observed).toEqual({
      maxTokensField: "max_completion_tokens",
      extra: "kept",
      streaming: true,
      streamingToolCalls: false,
      includeUsage: true,
      cachedInsideInput: false,
    });
  });

  test("unclear results leave fields out while still merging observed data", () => {
    const report: CalibrationReport = {
      probedAt: "2026-11-19T00:00:00.000Z",
      results: {
        failed: {
          status: "fail",
          detail: "HTTP 500",
          observed: { maxTokensField: "max_tokens", attemptStatus: 500 },
        },
        unsupported: {
          status: "unsupported",
          observed: { streaming: true },
        },
        errored: {
          status: "error",
          detail: "timeout",
          observed: { includeUsage: true },
        },
        badValue: {
          status: "pass",
          observed: { maxTokensField: "unknown_field", streamingToolCalls: "yes", cachedInsideInput: 1 },
        },
      },
    };

    const derived = deriveProfile(report);
    expect(derived.fields).toEqual({});
    expect("maxTokensField" in derived.fields).toBe(false);
    expect("streaming" in derived.fields).toBe(false);
    expect("streamingToolCalls" in derived.fields).toBe(false);
    expect("includeUsage" in derived.fields).toBe(false);
    expect("cachedInsideInput" in derived.fields).toBe(false);
    expect(derived.observed).toEqual({
      maxTokensField: "unknown_field",
      attemptStatus: 500,
      streaming: true,
      includeUsage: true,
      streamingToolCalls: "yes",
      cachedInsideInput: 1,
    });
  });

  test("maps streaming and streamingToolCalls from stream-tools and keeps other tool observations in observed only", () => {
    const report: CalibrationReport = {
      probedAt: "2026-11-19T00:00:00.000Z",
      results: {
        "tool-call": {
          status: "pass",
          observed: { toolCallMode: "xml_reasoning" },
        },
        "stream-tools": {
          status: "pass",
          observed: { streaming: true, streamingToolCalls: true },
        },
        parallel: {
          status: "pass",
          observed: { parallelToolCalls: false, parallelParamRejected: true },
        },
        "tool-choice-required": {
          status: "unsupported",
          observed: { toolChoiceRequired: "rejected" },
        },
        "long-argument": {
          status: "pass",
          observed: { longArgumentOk: true },
        },
      },
    };

    const derived = deriveProfile(report);
    expect(derived.fields).toEqual({
      streaming: true,
      streamingToolCalls: true,
    });
    expect(derived.observed).toEqual({
      toolCallMode: "xml_reasoning",
      streaming: true,
      streamingToolCalls: true,
      parallelToolCalls: false,
      parallelParamRejected: true,
      toolChoiceRequired: "rejected",
      longArgumentOk: true,
    });
  });

  test("maps streamUsage to includeUsage and cachedInsideInput from cache-reuse, omitting when unclear", () => {
    const clearReport: CalibrationReport = {
      probedAt: "2026-11-19T00:00:00.000Z",
      results: {
        "server-type": {
          status: "pass",
          observed: { serverType: "vllm", advertisedContext: 32768 },
        },
        "effective-context": {
          status: "pass",
          detail: "truncated",
          observed: { effectiveContext: 4096 },
        },
        "usage-fields": {
          status: "pass",
          observed: {
            streamUsage: true,
            cachedTokensField: "usage.prompt_tokens_details.cached_tokens",
            reasoningField: "reasoning",
          },
        },
        "cache-reuse": {
          status: "pass",
          observed: { cacheReuse: true, cachedInsideInput: false },
        },
      },
    };

    const clear = deriveProfile(clearReport);
    expect(clear.fields).toEqual({
      includeUsage: true,
      cachedInsideInput: false,
    });
    expect(clear.observed).toEqual({
      serverType: "vllm",
      advertisedContext: 32768,
      effectiveContext: 4096,
      streamUsage: true,
      cachedTokensField: "usage.prompt_tokens_details.cached_tokens",
      reasoningField: "reasoning",
      cacheReuse: true,
      cachedInsideInput: false,
    });

    const unclearReport: CalibrationReport = {
      probedAt: "2026-11-19T00:00:00.000Z",
      results: {
        "usage-fields": {
          status: "pass",
          observed: { streamUsage: false, cachedTokensField: null, reasoningField: null },
        },
        "cache-reuse": {
          status: "pass",
          observed: { cacheReuse: true },
        },
      },
    };

    const unclear = deriveProfile(unclearReport);
    expect(unclear.fields).toEqual({ includeUsage: false });
    expect("cachedInsideInput" in unclear.fields).toBe(false);
  });
});
