import { expect, test } from "bun:test";
import { sanitizeText } from "../src/sanitize.ts";

const ESC = "\u001b";
const BEL = "\u0007";
const CSI = `${ESC}[`;
const OSC = `${ESC}]`;

test("osc 52 clipboard write is inert", () => {
  expect(sanitizeText(`a${OSC}52;c;SGVsbG8=${BEL}b`)).toBe("ab");
});

test("osc 8 link is inert", () => {
  expect(sanitizeText(`${OSC}8;;https://example.com${BEL}link${OSC}8;;${BEL}`)).toBe("link");
});

test("xterm title set is inert", () => {
  expect(sanitizeText(`${OSC}0;title${BEL}hi`)).toBe("hi");
});

test("csi clear screen is inert", () => {
  expect(sanitizeText(`${CSI}2J${CSI}Hok`)).toBe("ok");
});

test("csi color sequence is inert", () => {
  expect(sanitizeText(`${CSI}31mred${CSI}0m`)).toBe("red");
});

test("8-bit csi and osc are inert", () => {
  expect(sanitizeText("\u009b31mred\u009dignored\u0007done")).toBe("reddone");
});

test("dcs sequence is inert", () => {
  expect(sanitizeText(`start${ESC}Pqpayload${ESC}\\end`)).toBe("startend");
});

test("unterminated sequence is removed to the end", () => {
  expect(sanitizeText(`ok${CSI}31m`)).toBe("ok");
  expect(sanitizeText(`ok${OSC}0;title`)).toBe("ok");
});

test("carriage return handling", () => {
  expect(sanitizeText("a\u000d\u000ab")).toBe("a\u000ab");
  expect(sanitizeText("a\u000db")).toBe("ab");
});

test("plain text tabs newlines and wide chars unchanged", () => {
  expect(sanitizeText("hi\u0009there\u000aline2")).toBe("hi\u0009there\u000aline2");
  expect(sanitizeText("\u4f60\u597d \ud83c\udf0d emoji")).toBe("\u4f60\u597d \ud83c\udf0d emoji");
});

test("c0 controls except tab and newline are dropped", () => {
  expect(sanitizeText("a\u0001\u0002b")).toBe("ab");
});
