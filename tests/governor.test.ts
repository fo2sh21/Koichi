import { describe, expect, test } from "bun:test";
import { decideLevel, resolveGovernor } from "../src/context/governor.ts";

describe("resolveGovernor", () => {
  test("no window: only the reminder threshold", () => {
    expect(resolveGovernor()).toEqual({ reminderTokens: 200_000 });
  });

  test("a window sets the soon and now thresholds", () => {
    expect(resolveGovernor({ effectiveWindow: 1_000_000 })).toEqual({
      effectiveWindow: 1_000_000,
      reminderTokens: 200_000,
      soonTokens: 450_000,
      nowTokens: 850_000,
    });
  });

  test("each invalid setting throws with its name", () => {
    expect(() => resolveGovernor({ effectiveWindow: 0 })).toThrow("invalid governor setting: effectiveWindow");
    expect(() => resolveGovernor({ effectiveWindow: 1.5 })).toThrow("invalid governor setting: effectiveWindow");
    expect(() => resolveGovernor({ reminderTokens: -1 })).toThrow("invalid governor setting: reminderTokens");
    expect(() => resolveGovernor({ soonFraction: 0 })).toThrow("invalid governor setting: soonFraction");
    expect(() => resolveGovernor({ nowFraction: 1 })).toThrow("invalid governor setting: nowFraction");
    expect(() => resolveGovernor({ soonFraction: 0.9, nowFraction: 0.8 })).toThrow("invalid governor setting: soonFraction");
  });
});

describe("decideLevel", () => {
  test("defaults with no window", () => {
    const cfg = resolveGovernor();
    expect(decideLevel(cfg, 199_999, 0)).toEqual({ level: 0, fire: false });
    expect(decideLevel(cfg, 200_000, 0)).toEqual({ level: 1, fire: true, action: "remind" });
    expect(decideLevel(cfg, 5_000_000, 0)).toEqual({ level: 1, fire: true, action: "remind" });
  });

  test("a 1M window climbs through all three levels", () => {
    const cfg = resolveGovernor({ effectiveWindow: 1_000_000 });
    expect(decideLevel(cfg, 200_000, 0).level).toBe(1);
    expect(decideLevel(cfg, 450_000, 0)).toEqual({ level: 2, fire: true, action: "compact_soon" });
    expect(decideLevel(cfg, 850_000, 0)).toEqual({ level: 3, fire: true, action: "compact_now" });
  });

  test("a small window skips the reminder", () => {
    const cfg = resolveGovernor({ effectiveWindow: 128_000 });
    expect(cfg.soonTokens).toBe(57_600);
    expect(decideLevel(cfg, 57_599, 0)).toEqual({ level: 0, fire: false });
    expect(decideLevel(cfg, 60_000, 0).action).toBe("compact_soon");
    expect(decideLevel(cfg, 110_000, 0).action).toBe("compact_now");
  });

  test("each level fires once per stretch", () => {
    const cfg = resolveGovernor({ effectiveWindow: 1_000_000 });
    expect(decideLevel(cfg, 500_000, 2)).toEqual({ level: 2, fire: false });
    expect(decideLevel(cfg, 900_000, 2)).toEqual({ level: 3, fire: true, action: "compact_now" });
    expect(decideLevel(cfg, 900_000, 3)).toEqual({ level: 3, fire: false });
    expect(decideLevel(cfg, 100_000, 3)).toEqual({ level: 0, fire: false });
  });

  test("jumping past every trigger goes straight to level 3", () => {
    expect(decideLevel(resolveGovernor({ effectiveWindow: 1_000_000 }), 999_999, 0).level).toBe(3);
  });

  test("a bad token count throws", () => {
    const cfg = resolveGovernor();
    expect(() => decideLevel(cfg, -1, 0)).toThrow("invalid token count");
    expect(() => decideLevel(cfg, Number.NaN, 0)).toThrow("invalid token count");
  });
});
