import { describe, expect, test } from "bun:test";
import { randomBytes, randomInt } from "node:crypto";
import { registerLoadedSecret, scrubStringWithFlag } from "../src/core/scrub.ts";
import { secretsPossiblyIn } from "../src/core/scrub-prefilter.ts";

const direct = (text: string, secrets: ReadonlySet<string>) => [...secrets].filter((s) => text.includes(s)).sort();

describe("secret prefilter", () => {
  test("finds exactly the secrets a direct search finds", () => {
    const alphabets = ["ab", "abcdef0123456789", "aé\u4e00\ud83d\ude00\u0161"];
    const next = (n: number) => randomInt(n);
    let hits = 0;
    for (const alphabet of alphabets) {
      const word = (n: number) => Array.from({ length: n }, () => alphabet[next(alphabet.length)]).join("");
      for (let round = 0; round < 60; round++) {
        const secrets = new Set<string>();
        while (secrets.size < 60) secrets.add(word(8 + next(6)));
        const list = [...secrets];
        const text = word(next(9)) + list[next(60)] + word(next(400)) + list[next(60)]!.slice(1) + list[next(60)];
        const expected = direct(text, secrets);
        hits += expected.length;
        expect([...secretsPossiblyIn(text, secrets)].sort()).toEqual(expected);
      }
    }
    expect(hits).toBeGreaterThan(300);
  });

  test("sees secrets added after the first search and handles short text", () => {
    const secrets = new Set(Array.from({ length: 40 }, () => randomBytes(10).toString("hex")));
    expect([...secretsPossiblyIn("late-value", secrets)]).toEqual([]);
    secrets.add("late-value");
    expect([...secretsPossiblyIn("late-value", secrets)]).toEqual(["late-value"]);
    expect([...secretsPossiblyIn("abc", secrets)]).toEqual([]);
  });

  test("scrubs plain and encoded values when many secrets are loaded", () => {
    const values = Array.from({ length: 40 }, () => randomBytes(12).toString("hex"));
    for (const v of values) registerLoadedSecret(v);
    for (const v of values) {
      const url = [...v].map((c) => `%${c.charCodeAt(0).toString(16)}`).join("");
      for (const form of [v, Buffer.from(v).toString("base64"), Buffer.from(v).toString("hex"), url]) {
        const { out, matchedSecretValue } = scrubStringWithFlag(`start ${form} end`);
        expect(matchedSecretValue).toBe(true);
        expect(out).not.toContain(form);
      }
    }
  });
});
