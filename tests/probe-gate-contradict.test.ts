import { describe, expect, test } from "bun:test";
import { deriveProbes, runProbes, type ProbeSpec } from "../src/context/probe-gate.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";

const found = (summary: string, p: ProbeSpec): boolean => runProbes(summary, [p])[0]!.found;
const value = (summary: string): boolean => found(summary, { name: "value", value: "port=8080" });

describe("disowning in other words (#223)", () => {
  test("paraphrased or later disowning does not count", () => {
    expect(value("port=8080 was the old one; it is 8081 now.")).toBe(false);
    expect(value("port=8080. That's wrong, the service moved.")).toBe(false);
    expect(value("port=8080 -> 8081 after the config change.")).toBe(false);
    expect(value("port changed from port=8080 to 8081.")).toBe(false);
    expect(value("It used to be port=8080.")).toBe(false);
    expect(value("Use 8081 instead of port=8080.")).toBe(false);
    expect(value("port=8080 is no longer used.")).toBe(false);
  });

  test("ordinary statements with a negation elsewhere still count", () => {
    expect(value("port=8080 is not changed by this fix.")).toBe(true);
    expect(value("Use port=8080 instead of 8081.")).toBe(true);
    expect(value("port=8080. That config is loaded at boot.")).toBe(true);
    expect(value("The service listens on port=8080 and does not retry.")).toBe(true);
  });
});

describe("other probe kinds", () => {
  test("a failing command reported as fixed does not count", () => {
    const p: ProbeSpec = { name: "failing_command", value: "bun test tests/spill.test.ts" };
    expect(found("Last failing: bun test tests/spill.test.ts (1 fail).", p)).toBe(true);
    expect(found("bun test tests/spill.test.ts now passes.", p)).toBe(false);
  });

  test("a first error reported as gone does not count", () => {
    const p: ProbeSpec = { name: "first_error", value: "(fail) spill > caps at 8k" };
    expect(found("First error: (fail) spill > caps at 8k", p)).toBe(true);
    expect(found("(fail) spill > caps at 8k is fixed.", p)).toBe(false);
  });

  test("a next step reported as done does not count", () => {
    const p: ProbeSpec = { name: "next_step", value: "add a spill config flag" };
    expect(found("Next: add a spill config flag.", p)).toBe(true);
    expect(found("add a spill config flag is done.", p)).toBe(false);
  });
});

describe("bare file names", () => {
  const call = (id: string, name: string, args: unknown): TranscriptItem => ({ kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, idGenerated: false, name, args }] });
  const ok = (id: string): TranscriptItem => ({ kind: "tool_result", toolCallId: id, ok: true, content: "{}" });

  test("a bare name counts when the run used only one file of that name", () => {
    const probes = deriveProbes([call("e1", "edit_file", { path: "src/auth/login.ts" }), ok("e1")]);
    expect(probes[0]).toEqual({ name: "file", value: "src/auth/login.ts" });
    expect(found("Edited login.ts.", probes[0]!)).toBe(true);
  });

  test("a bare name does not count when the run also used another file of that name", () => {
    const probes = deriveProbes([call("r1", "read_file", { path: "src/other/login.ts" }), ok("r1"), call("e1", "edit_file", { path: "src/auth/login.ts" }), ok("e1")]);
    const file = probes.find((p) => p.name === "file")!;
    expect(file.ambiguous).toBe(true);
    expect(found("Edited login.ts.", file)).toBe(false);
    expect(found("Edited auth/login.ts.", file)).toBe(true);
    expect(found("Edited src/other/login.ts.", file)).toBe(false);
  });

  test("a file the summary says was not touched does not count", () => {
    expect(found("Did not edit src/auth/login.ts.", { name: "file", value: "src/auth/login.ts" })).toBe(false);
    expect(found("Data comes from src/auth/login.ts.", { name: "file", value: "src/auth/login.ts" })).toBe(true);
  });
});
