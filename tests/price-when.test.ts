import { describe, expect, test } from "bun:test";
import { evalWhen } from "../src/providers/price-when.ts";

const THU_0230 = Date.UTC(2026, 10, 19, 2, 30, 0);

describe("evalWhen", () => {
  test("evaluates all comparison ops on context", () => {
    const facts = { contextTokens: 1000, nowMs: THU_0230 };
    expect(evalWhen({ context: { gt: 999 } }, facts)).toBe(true);
    expect(evalWhen({ context: { gt: 1000 } }, facts)).toBe(false);
    expect(evalWhen({ context: { gte: 1000 } }, facts)).toBe(true);
    expect(evalWhen({ context: { gte: 1001 } }, facts)).toBe(false);
    expect(evalWhen({ context: { lt: 1001 } }, facts)).toBe(true);
    expect(evalWhen({ context: { lt: 1000 } }, facts)).toBe(false);
    expect(evalWhen({ context: { lte: 1000 } }, facts)).toBe(true);
    expect(evalWhen({ context: { lte: 999 } }, facts)).toBe(false);
    expect(evalWhen({ context: { equals: 1000 } }, facts)).toBe(true);
    expect(evalWhen({ context: { equals: 999 } }, facts)).toBe(false);
    expect(evalWhen({ context: { gte: 500, lt: 1500 } }, facts)).toBe(true);
    expect(evalWhen({ context: { gte: 500, lt: 1000 } }, facts)).toBe(false);
  });

  test("evaluates all comparison ops on utc_hours", () => {
    const facts = { contextTokens: 0, nowMs: Date.UTC(2026, 10, 19, 2, 30, 45) };
    expect(evalWhen({ utc_hours: { gt: "02:29" } }, facts)).toBe(true);
    expect(evalWhen({ utc_hours: { gt: "02:30" } }, facts)).toBe(false);
    expect(evalWhen({ utc_hours: { gte: "02:30" } }, facts)).toBe(true);
    expect(evalWhen({ utc_hours: { gte: "02:31" } }, facts)).toBe(false);
    expect(evalWhen({ utc_hours: { lt: "02:31" } }, facts)).toBe(true);
    expect(evalWhen({ utc_hours: { lt: "02:30" } }, facts)).toBe(false);
    expect(evalWhen({ utc_hours: { lte: "02:30" } }, facts)).toBe(true);
    expect(evalWhen({ utc_hours: { lte: "02:29" } }, facts)).toBe(false);
    expect(evalWhen({ utc_hours: { equals: "02:30" } }, facts)).toBe(true);
    expect(evalWhen({ utc_hours: { equals: "02:31" } }, facts)).toBe(false);
  });

  test("evaluates in and equals on utc_days", () => {
    const thuFacts = { contextTokens: 0, nowMs: THU_0230 };
    const satFacts = { contextTokens: 0, nowMs: Date.UTC(2026, 10, 21, 2, 30, 0) };
    expect(evalWhen({ utc_days: { equals: "thu" } }, thuFacts)).toBe(true);
    expect(evalWhen({ utc_days: { equals: "fri" } }, thuFacts)).toBe(false);
    expect(evalWhen({ utc_days: { in: ["mon", "thu", "fri"] } }, thuFacts)).toBe(true);
    expect(evalWhen({ utc_days: { in: ["mon", "thu", "fri"] } }, satFacts)).toBe(false);
  });

  test("evaluates all comparison ops on date for YYYY-MM-DD and full timestamps", () => {
    const facts = { contextTokens: 0, nowMs: Date.UTC(2026, 11, 1, 12, 0, 0) };
    expect(evalWhen({ date: { gt: "2026-12-01" } }, facts)).toBe(true);
    expect(evalWhen({ date: { gte: "2026-12-01" } }, facts)).toBe(true);
    expect(evalWhen({ date: { lt: "2026-12-02" } }, facts)).toBe(true);
    expect(evalWhen({ date: { lte: "2026-12-01" } }, facts)).toBe(false);
    expect(evalWhen({ date: { equals: "2026-12-01T12:00:00Z" } }, facts)).toBe(true);
    expect(evalWhen({ date: { equals: "2026-12-01T14:00:00+02:00" } }, facts)).toBe(true);
    expect(evalWhen({ date: { gte: "2026-12-01T12:00:00Z", lt: "2026-12-01T12:00:01Z" } }, facts)).toBe(true);
    expect(evalWhen({ date: { gt: "2026-12-01T12:00:00Z" } }, facts)).toBe(false);
    expect(evalWhen({ date: { lte: "2026-12-01T12:00:00Z" } }, facts)).toBe(true);
  });

  test("evaluates boolean combinators all, any, not and multi-key conjunction", () => {
    const facts = { contextTokens: 5000, nowMs: THU_0230 };
    expect(
      evalWhen(
        {
          all: [{ context: { gt: 1000 } }, { utc_days: { equals: "thu" } }],
        },
        facts,
      ),
    ).toBe(true);
    expect(
      evalWhen(
        {
          all: [{ context: { gt: 1000 } }, { utc_days: { equals: "fri" } }],
        },
        facts,
      ),
    ).toBe(false);
    expect(
      evalWhen(
        {
          any: [{ utc_days: { equals: "fri" } }, { context: { equals: 5000 } }],
        },
        facts,
      ),
    ).toBe(true);
    expect(
      evalWhen(
        {
          any: [{ utc_days: { equals: "fri" } }, { context: { lt: 100 } }],
        },
        facts,
      ),
    ).toBe(false);
    expect(evalWhen({ not: { context: { gt: 10_000 } } }, facts)).toBe(true);
    expect(evalWhen({ not: { context: { gt: 1000 } } }, facts)).toBe(false);
    expect(evalWhen({ context: { gt: 1000 }, utc_days: { equals: "thu" } }, facts)).toBe(true);
    expect(evalWhen({ context: { gt: 1000 }, utc_days: { equals: "fri" } }, facts)).toBe(false);
    expect(evalWhen({}, facts)).toBe(true);
  });

  test("unknown keys are false and not of an unknown key is true", () => {
    const facts = { contextTokens: 1000, nowMs: THU_0230 };
    expect(evalWhen({ service_tier: { equals: "fast" } }, facts)).toBe(false);
    expect(evalWhen({ region: { equals: "us-east" } }, facts)).toBe(false);
    expect(evalWhen({ holiday: { equals: "CN" } }, facts)).toBe(false);
    expect(evalWhen({ thinking: { equals: true } }, facts)).toBe(false);
    expect(evalWhen({ anything_new: 42 }, facts)).toBe(false);
    expect(evalWhen({ context: { gt: 0 }, service_tier: { equals: "fast" } }, facts)).toBe(false);
    expect(evalWhen({ not: { holiday: { equals: "CN" } } }, facts)).toBe(true);
  });

  test("malformed ops, values, and non-finite inputs are false", () => {
    const facts = { contextTokens: 1000, nowMs: THU_0230 };
    expect(evalWhen(null, facts)).toBe(false);
    expect(evalWhen([], facts)).toBe(false);
    expect(evalWhen("context", facts)).toBe(false);
    expect(evalWhen({ context: {} }, facts)).toBe(false);
    expect(evalWhen({ context: { gt: "1000" } }, facts)).toBe(false);
    expect(evalWhen({ context: { gt: Number.NaN } }, facts)).toBe(false);
    expect(evalWhen({ context: { ne: 100 } }, facts)).toBe(false);
    expect(evalWhen({ context: { gt: 0 } }, { contextTokens: Number.NaN, nowMs: THU_0230 })).toBe(false);
    expect(evalWhen({ utc_hours: { gte: "24:00" } }, facts)).toBe(false);
    expect(evalWhen({ utc_hours: { gte: "12:60" } }, facts)).toBe(false);
    expect(evalWhen({ utc_hours: { gte: "2:30" } }, facts)).toBe(false);
    expect(evalWhen({ utc_days: { in: ["mon", "funday"] } }, facts)).toBe(false);
    expect(evalWhen({ utc_days: { gt: "mon" } }, facts)).toBe(false);
    expect(evalWhen({ utc_days: { equals: "thursday" } }, facts)).toBe(false);
    expect(evalWhen({ date: { gte: "2026-02-30" } }, facts)).toBe(false);
    expect(evalWhen({ date: { gte: "not-a-date" } }, facts)).toBe(false);
    expect(evalWhen({ date: { gte: "2026-12-01T12:00:00" } }, facts)).toBe(false);
    expect(evalWhen({ all: "not-array" }, facts)).toBe(false);
    expect(evalWhen({ any: {} }, facts)).toBe(false);
    expect(evalWhen({ not: null }, facts)).toBe(false);

    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const badFacts = { contextTokens: 1000, nowMs: badNow };
      expect(evalWhen({ utc_hours: { gte: "00:00" } }, badFacts)).toBe(false);
      expect(evalWhen({ utc_days: { in: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] } }, badFacts)).toBe(false);
      expect(evalWhen({ date: { gte: "2020-01-01" } }, badFacts)).toBe(false);
      expect(evalWhen({ context: { gt: 500 } }, badFacts)).toBe(true);
    }
  });
});
