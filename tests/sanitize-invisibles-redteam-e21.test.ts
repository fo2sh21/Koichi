import { expect, test } from "bun:test";
import { sanitizeText } from "../src/client/sanitize.ts";

const ESC = String.fromCharCode(27);
const C = (cp: number) => String.fromCodePoint(cp);

test("sanitize strips U+2028 line separator", () => {
  const out = sanitizeText(`a${C(0x2028)}b`);
  expect(out.includes(C(0x2028))).toBe(false);
});

test("sanitize strips U+2029 paragraph separator", () => {
  const out = sanitizeText(`a${C(0x2029)}b`);
  expect(out.includes(C(0x2029))).toBe(false);
});

test("sanitize strips U+180E mongolian vowel separator", () => {
  const out = sanitizeText(`a${C(0x180e)}b`);
  expect(out.includes(C(0x180e))).toBe(false);
});

test("sanitize strips variation selector U+FE0F", () => {
  const out = sanitizeText(`a${C(0xfe0f)}b`);
  expect(out.includes(C(0xfe0f))).toBe(false);
});

test("sanitize strips tag char U+E0001", () => {
  const out = sanitizeText(`a${C(0xe0001)}b`);
  expect(out.includes(C(0xe0001))).toBe(false);
});

test("sanitize strips hangul filler U+3164", () => {
  const out = sanitizeText(`a${C(0x3164)}b`);
  expect(out.includes(C(0x3164))).toBe(false);
});

test("sanitize strips hangul choseong filler U+115F", () => {
  const out = sanitizeText(`a${C(0x115f)}b`);
  expect(out.includes(C(0x115f))).toBe(false);
});

test("sanitize strips soft hyphen U+00AD", () => {
  const out = sanitizeText(`a${C(0x00ad)}b`);
  expect(out.includes(C(0x00ad))).toBe(false);
});
