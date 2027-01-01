import { expect, test } from "bun:test";
import { scrubStringLarge } from "../src/core/scrub.ts";

test("a long run of escaped quotes is scrubbed quickly and a field after it is still redacted", () => {
  const output = `${'"'.repeat(1000)}\n`.repeat(40);
  const text = JSON.stringify({ exitCode: 0, output, password: "hunter2hunter2" });

  const started = performance.now();
  const scrubbed = scrubStringLarge(text);
  const elapsed = performance.now() - started;

  expect(JSON.parse(scrubbed)).toEqual({ exitCode: 0, output, password: "[REDACTED]" });
  expect(elapsed).toBeLessThan(2000);
});
