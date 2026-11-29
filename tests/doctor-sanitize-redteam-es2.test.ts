import { expect, test } from "bun:test";
import { sanitizeLine } from "../src/runtime/doctor/helpers.ts";
import { formatText } from "../src/runtime/doctor/format.ts";
import { formatEnvText } from "../src/runtime/doctor/env/runner.ts";
import type { DoctorTotals } from "../src/runtime/doctor/checks.ts";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const C1_CSI = String.fromCharCode(0x9b);
const C1_OSC = String.fromCharCode(0x9d);

function zeroTotals(byTool: Record<string, number> = {}): DoctorTotals {
  return {
    modelCalls: 0,
    toolCalls: 0,
    toolCallsByTool: byTool,
    tokensIn: 0,
    tokensCached: 0,
    tokensNew: 0,
    tokensOut: 0,
    tokensReasoning: 0,
    costUsd: 0,
    cacheShare: 0,
    wallTimeMs: 0,
    modelCallsPerToolCall: 0,
  };
}

test("sanitizeLine strips 8-bit C1 CSI", () => {
  expect(sanitizeLine(`${C1_CSI}2J`).includes(C1_CSI)).toBe(false);
});

test("sanitizeLine strips 8-bit C1 OSC", () => {
  expect(sanitizeLine(`${C1_OSC}exfil${BEL}`).includes(C1_OSC)).toBe(false);
});

test("doctor text emits no live C1 from session titles", () => {
  const out = formatText({
    sessionId: "s1",
    runIds: [],
    totals: zeroTotals(),
    findings: [],
    sessionMeta: {
      sessionId: "s1",
      title: `${C1_OSC}52;;clip${BEL}`,
      projectRoot: "/tmp/p",
      model: null,
      turns: 0,
    },
  });
  expect(out.includes(C1_OSC)).toBe(false);
});

test("doctor text emits no live escapes from model-named tools", () => {
  const out = formatText({
    sessionId: null,
    runIds: ["r1"],
    totals: zeroTotals({ [`run_cmd${ESC}[2J`]: 1 }),
    findings: [],
    sessionMeta: null,
  });
  expect(out.includes(ESC)).toBe(false);
});

test("doctor env emits no live C1 from env values", () => {
  const out = formatEnvText([
    { group: "terminal", level: "ok", code: "terminal-id", message: `${C1_OSC}52;;clip${BEL}` },
  ]);
  expect(out.includes(C1_OSC)).toBe(false);
});
