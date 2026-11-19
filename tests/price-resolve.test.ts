import { describe, expect, test } from "bun:test";
import type { Cost } from "../src/providers/price-catalog.ts";
import { resolvePrices } from "../src/providers/price-resolve.ts";

const DEEPSEEK_V4_FLASH_COST: Cost = {
  text: {
    input: {
      price: 0.15,
      cache: {
        read: 0.003,
      },
    },
    output: {
      price: 0.6,
    },
  },
  multipliers: [
    {
      when: {
        utc_days: {
          in: ["mon", "tue", "wed", "thu", "fri"],
        },
        any: [
          {
            all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }],
          },
          {
            all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }],
          },
        ],
        not: {
          holiday: {
            equals: "CN",
          },
        },
      },
      factor: 2,
    },
  ],
};

describe("resolvePrices", () => {
  test("returns null when text.input or text.output is missing", () => {
    const facts = { contextTokens: 0, nowMs: 0 };
    expect(resolvePrices(undefined, facts)).toBeNull();
    expect(resolvePrices(null, facts)).toBeNull();
    expect(resolvePrices({ text: { input: { price: 1 } } } as unknown as Cost, facts)).toBeNull();
    expect(resolvePrices({ text: { output: { price: 1 } } } as unknown as Cost, facts)).toBeNull();
  });

  test("defaults cache read and cache write to input price", () => {
    const cost: Cost = {
      text: {
        input: { price: 2 },
        output: { price: 8 },
      },
    };
    expect(resolvePrices(cost, { contextTokens: 0, nowMs: 0 })).toEqual({
      inputPerM: 2,
      cachedReadPerM: 2,
      cacheWritePerM: 2,
      outputPerM: 8,
    });
  });

  test("resolves cache write from a TTL map preferring 5m then first entry", () => {
    const with5m: Cost = {
      text: {
        input: {
          price: 3,
          cache: {
            read: 0.3,
            write: { "1h": 6, "5m": 3.75 },
          },
        },
        output: { price: 15 },
      },
    };
    expect(resolvePrices(with5m, { contextTokens: 0, nowMs: 0 })).toEqual({
      inputPerM: 3,
      cachedReadPerM: 0.3,
      cacheWritePerM: 3.75,
      outputPerM: 15,
    });

    const without5m: Cost = {
      text: {
        input: {
          price: 1,
          cache: {
            read: 0.1,
            write: { "30m": 1.25, "12h": 2.5 },
          },
        },
        output: { price: 4 },
      },
    };
    expect(resolvePrices(without5m, { contextTokens: 0, nowMs: 0 })).toEqual({
      inputPerM: 1,
      cachedReadPerM: 0.1,
      cacheWritePerM: 1.25,
      outputPerM: 4,
    });

    const emptyWriteMap: Cost = {
      text: {
        input: {
          price: 1,
          cache: {
            write: {},
          },
        },
        output: { price: 4 },
      },
    };
    expect(resolvePrices(emptyWriteMap, { contextTokens: 0, nowMs: 0 })).toEqual({
      inputPerM: 1,
      cachedReadPerM: 1,
      cacheWritePerM: 1,
      outputPerM: 4,
    });
  });

  test("applies ascending context tiers below, between, and above two tiers", () => {
    const cost: Cost = {
      text: {
        input: {
          price: 1,
          cache: { read: 0.1, write: 1.25 },
          overrides: [
            { when: { context: { gt: 100_000 } }, price: 2, cache: { read: 0.2 } },
            { when: { context: { gt: 200_000 } }, price: 4, cache: { read: 0.4, write: 5 } },
          ],
        },
        output: {
          price: 5,
          overrides: [
            { when: { context: { gt: 100_000 } }, price: 10 },
            { when: { context: { gt: 200_000 } }, price: 20 },
          ],
        },
      },
    };

    expect(resolvePrices(cost, { contextTokens: 50_000, nowMs: 0 })).toEqual({
      inputPerM: 1,
      cachedReadPerM: 0.1,
      cacheWritePerM: 1.25,
      outputPerM: 5,
    });
    expect(resolvePrices(cost, { contextTokens: 150_000, nowMs: 0 })).toEqual({
      inputPerM: 2,
      cachedReadPerM: 0.2,
      cacheWritePerM: 1.25,
      outputPerM: 10,
    });
    expect(resolvePrices(cost, { contextTokens: 250_000, nowMs: 0 })).toEqual({
      inputPerM: 4,
      cachedReadPerM: 0.4,
      cacheWritePerM: 5,
      outputPerM: 20,
    });
  });

  test("prices the real deepseek-v4-flash entry for peak weekday, off-peak weekday, and Saturday", () => {
    const weekdayPeak = Date.UTC(2026, 10, 19, 2, 30, 0);
    const weekdayOffPeak = Date.UTC(2026, 10, 19, 12, 0, 0);
    const saturdayPeakHour = Date.UTC(2026, 10, 21, 2, 30, 0);

    expect(resolvePrices(DEEPSEEK_V4_FLASH_COST, { contextTokens: 1000, nowMs: weekdayPeak })).toEqual({
      inputPerM: 0.3,
      cachedReadPerM: 0.006,
      cacheWritePerM: 0.3,
      outputPerM: 1.2,
    });
    expect(resolvePrices(DEEPSEEK_V4_FLASH_COST, { contextTokens: 1000, nowMs: weekdayOffPeak })).toEqual({
      inputPerM: 0.15,
      cachedReadPerM: 0.003,
      cacheWritePerM: 0.15,
      outputPerM: 0.6,
    });
    expect(resolvePrices(DEEPSEEK_V4_FLASH_COST, { contextTokens: 1000, nowMs: saturdayPeakHour })).toEqual({
      inputPerM: 0.15,
      cachedReadPerM: 0.003,
      cacheWritePerM: 0.15,
      outputPerM: 0.6,
    });
  });

  test("object factor scales only the named price and ignores unknown paths", () => {
    const cost: Cost = {
      text: {
        input: {
          price: 2,
          cache: { read: 0.5, write: 3 },
        },
        output: { price: 10 },
      },
      multipliers: [
        {
          when: { context: { gt: 0 } },
          factor: {
            text: {
              input: { price: 2 },
            },
            audio: { input: { price: 99 } },
          },
        },
        {
          when: { context: { gt: 10 } },
          factor: {
            text: {
              input: { cache: { read: 3, write: 0.5 } },
              output: { price: 1.5 },
            },
          },
        },
      ],
    };

    expect(resolvePrices(cost, { contextTokens: 5, nowMs: 0 })).toEqual({
      inputPerM: 4,
      cachedReadPerM: 0.5,
      cacheWritePerM: 3,
      outputPerM: 10,
    });
    expect(resolvePrices(cost, { contextTokens: 20, nowMs: 0 })).toEqual({
      inputPerM: 4,
      cachedReadPerM: 1.5,
      cacheWritePerM: 1.5,
      outputPerM: 15,
    });
  });

  test("supports text-level numeric factor and skips non-matching unknown multiplier conditions", () => {
    const cost: Cost = {
      text: {
        input: {
          price: 8,
          cache: { read: 0.2, write: 10 },
        },
        output: { price: 40 },
      },
      multipliers: [
        {
          when: { service_tier: { equals: "fast" } },
          factor: { text: 2 },
        },
        {
          when: { context: { gte: 1000 } },
          factor: { text: 0.5 },
        },
      ],
    };

    expect(resolvePrices(cost, { contextTokens: 500, nowMs: 0 })).toEqual({
      inputPerM: 8,
      cachedReadPerM: 0.2,
      cacheWritePerM: 10,
      outputPerM: 40,
    });
    expect(resolvePrices(cost, { contextTokens: 1000, nowMs: 0 })).toEqual({
      inputPerM: 4,
      cachedReadPerM: 0.1,
      cacheWritePerM: 5,
      outputPerM: 20,
    });
  });
});
