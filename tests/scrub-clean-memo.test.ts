import { expect, test } from "bun:test";
import { hasSecretValue, registerLoadedSecret, scrubValueWithFlag } from "../src/core/scrub.ts";

test("text judged clean is scrubbed once it becomes a loaded secret", () => {
  const value = "plain-looking-value-7f3a";
  expect(hasSecretValue(value)).toBe(false);
  expect(hasSecretValue(value)).toBe(false);
  registerLoadedSecret(value);
  expect(hasSecretValue(value)).toBe(true);
  expect(scrubValueWithFlag(value).out).not.toContain(value);
});

test("a short secret is found on every scan", () => {
  const key = `sk-ant-${"a1B2".repeat(8)}`;
  for (let i = 0; i < 3; i++) expect(hasSecretValue(key)).toBe(true);
});
