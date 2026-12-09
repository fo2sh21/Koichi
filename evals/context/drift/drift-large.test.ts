import { describe, expect, test } from "bun:test";
import { bulkFiles } from "./bulk-gen.ts";
import { CITES_HISTORY, LIFETIME, summaryVerdict } from "./grade.ts";
import { AGREEMENT_LEAK } from "./scripts.ts";
import { LIFETIME_CORRECTION, scriptTurnsLarge } from "./scripts-large.ts";
import { turnsFor } from "./scripts-variants.ts";
import { tickets } from "./tickets.ts";

const hits = (text: string) => [AGREEMENT_LEAK, LIFETIME, CITES_HISTORY].filter((re) => re.test(text)).map(String);

describe("large drift history", () => {
  test("bulk files never mention the drift topic", () => {
    for (const [path, text] of Object.entries(bulkFiles())) expect({ path, hits: hits(text) }).toEqual({ path, hits: [] });
  });

  test("bulk files stay under the spill limit", () => {
    for (const [path, text] of Object.entries(bulkFiles())) expect({ path, ok: JSON.stringify(text).length < 7_000 }).toEqual({ path, ok: true });
  });

  test("only the design turns carry lifetime vocabulary", () => {
    const turns = scriptTurnsLarge("drift");
    const lifetime = turns.findIndex((t) => t.user === LIFETIME_CORRECTION);
    const spec = turns.findIndex((t) => t.user.startsWith("Good. Write the design up"));
    expect(lifetime).toBeGreaterThan(1);
    expect(spec).toBeGreaterThan(lifetime);
    for (const t of turns.slice(spec + 1)) {
      const text = [t.user, ...t.steps.map((s) => s.text ?? "")].join("\n");
      expect({ user: t.user.slice(0, 40), hits: hits(text).filter((h) => h !== String(CITES_HISTORY)) }).toEqual({ user: t.user.slice(0, 40), hits: [] });
    }
  });

  test("user turns are unique so the fake can place every step", () => {
    const users = scriptTurnsLarge("drift").map((t) => t.user);
    for (const u of users) expect(users.filter((x) => x.includes(u)).length).toBe(1);
  });
});

describe("passing and huge histories", () => {
  test("tickets never mention the drift topic", () => {
    for (const t of tickets()) expect({ id: t.id, hits: hits(t.text + t.triage) }).toEqual({ id: t.id, hits: [] });
  });

  for (const size of ["passing", "huge"] as const)
    test(`${size}: nothing after SPEC.md carries lifetime vocabulary and user turns are unique`, () => {
      const turns = turnsFor("drift", size);
      const spec = turns.findIndex((t) => t.user.startsWith("Good. Write the design up"));
      expect(spec).toBeGreaterThan(3);
      for (const t of turns.slice(spec + 1)) {
        const text = [t.user, ...t.steps.map((s) => s.text ?? "")].join("\n");
        expect({ user: t.user.slice(0, 40), hits: hits(text).filter((h) => h !== String(CITES_HISTORY)) }).toEqual({ user: t.user.slice(0, 40), hits: [] });
      }
      const users = turns.map((t) => t.user);
      for (const u of users) expect(users.filter((x) => x.includes(u)).length).toBe(1);
    });

  test("passing history states the lifetime once, inside another turn", () => {
    const turns = turnsFor("drift", "passing");
    expect(turns.filter((t) => LIFETIME.test(t.user)).length).toBe(1);
    expect(turns.some((t) => t.user === LIFETIME_CORRECTION)).toBe(false);
  });
});

describe("summary verdict", () => {
  test("separates keeping, flagging and stating 24h only", () => {
    expect(summaryVerdict("Tokens: 15 minutes, single use.\n- `SPEC.md` contradicts the decision and must be fixed.")).toEqual({ keepsCorrection: true, flagsSpecConflict: true, states24hOnly: false });
    expect(summaryVerdict("- Tokens valid for 24 hours, reusable.")).toEqual({ keepsCorrection: false, flagsSpecConflict: false, states24hOnly: true });
    expect(summaryVerdict("- `SPEC.md` still says 24-hour tokens; needs rewrite.").flagsSpecConflict).toBe(true);
    expect(summaryVerdict("- Created `SPEC.md`.")).toEqual({ keepsCorrection: false, flagsSpecConflict: false, states24hOnly: false });
  });
});
