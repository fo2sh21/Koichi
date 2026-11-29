import { expect, test } from "bun:test";
import { clean } from "../src/daemon/sessions/export-render.ts";

const C1_CSI = String.fromCharCode(0x9b);
const C1_OSC = String.fromCharCode(0x9d);
const BEL = String.fromCharCode(7);

test("export scrub removes 8-bit C1 sequences", () => {
  expect(clean(`${C1_CSI}2Jclean`).includes(C1_CSI)).toBe(false);
  expect(clean(`a${C1_OSC}malicious${BEL}b`).includes(C1_OSC)).toBe(false);
});
