import { describe, expect, test } from "bun:test";
import { bootstrapMean, mean, median, mulberry32, passAtK, quantile } from "./stats.ts";

describe("stats", () => {
  test("mulberry32 is deterministic per seed", () => {
    const a = mulberry32(7);
    const b = mulberry32(7);
    const xs = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(xs);
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(mulberry32(8)()).not.toBe(xs[0]);
  });

  test("mean and median", () => {
    expect(mean([])).toBeNull();
    expect(mean([1, 2, 6])).toBe(3);
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  test("passAtK uses the unbiased estimator", () => {
    expect(passAtK(2, 2, 3)).toBeNull();
    expect(passAtK(5, 0, 3)).toBe(0);
    expect(passAtK(5, 3, 3)).toBe(1);
    expect(passAtK(5, 1, 3)).toBeCloseTo(0.6);
    expect(passAtK(3, 1, 3)).toBe(1);
  });

  test("quantile interpolates", () => {
    expect(quantile([0, 10], 0.25)).toBe(2.5);
    expect(quantile([1, 2, 3], 0.5)).toBe(2);
  });

  test("bootstrap is seeded and brackets the mean", () => {
    const diffs = [1, 0, 1, 1, 0, 1, -1, 1];
    const a = bootstrapMean(diffs, { seed: 3, resamples: 2000 })!;
    expect(bootstrapMean(diffs, { seed: 3, resamples: 2000 })).toEqual(a);
    expect(a.n).toBe(8);
    expect(a.mean).toBe(0.5);
    expect(a.lo).toBeLessThan(0.5);
    expect(a.hi).toBeGreaterThan(0.5);
    expect(a.lo).toBeGreaterThanOrEqual(-1);
    expect(a.hi).toBeLessThanOrEqual(1);
  });

  test("bootstrap of constant diffs collapses", () => {
    expect(bootstrapMean([2, 2, 2], { resamples: 100 })).toEqual({ n: 3, mean: 2, lo: 2, hi: 2 });
    expect(bootstrapMean([])).toBeNull();
  });
});
