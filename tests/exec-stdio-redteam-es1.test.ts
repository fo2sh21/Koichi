import { expect, test } from "bun:test";
import { deniedStderrLine } from "../src/runtime/exec/exec.ts";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const C1_CSI = String.fromCharCode(0x9b);
const C1_OSC = String.fromCharCode(0x9d);

test("denied reason carrying OSC52 is inert on exec stderr", () => {
  const line = deniedStderrLine({
    type: "ask.resolved",
    decision: "denied",
    reason: `no ${ESC}]52;;aGk=${BEL}`,
  });
  expect(line).not.toBeNull();
  expect(line!.includes(ESC)).toBe(false);
});

test("denied reason carrying CSI clear is inert on exec stderr", () => {
  const line = deniedStderrLine({
    type: "ask.resolved",
    decision: "denied",
    reason: `no ${ESC}[2J`,
  });
  expect(line).not.toBeNull();
  expect(line!.includes(ESC)).toBe(false);
});

test("denied reason carrying C1 sequences is inert on exec stderr", () => {
  const line = deniedStderrLine({
    type: "ask.resolved",
    decision: "denied",
    reason: `no ${C1_CSI}2J ${C1_OSC}exfil${BEL}`,
  });
  expect(line).not.toBeNull();
  expect(line!.includes(C1_CSI)).toBe(false);
  expect(line!.includes(C1_OSC)).toBe(false);
});
