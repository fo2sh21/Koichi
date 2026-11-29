import { expect, test } from "bun:test";
import { sanitizeText } from "../src/sanitize.ts";

const RLO = String.fromCharCode(0x202e);
const ZWSP = String.fromCharCode(0x200b);

test("sanitizer removes bidi overrides and zero-width chars", () => {
  expect(sanitizeText(`a${RLO}b`).includes(RLO)).toBe(false);
  expect(sanitizeText(`a${ZWSP}b`).includes(ZWSP)).toBe(false);
});
