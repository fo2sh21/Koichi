// Lane B, finding B2. e26d4207290738c1-t1-gist-0 (ev 6140), dfed749d11552434-t1-gist-0 (ev 4178) and 6 more (9 compactions in all)
// compactions: a run_cmd the parser refused (never executed) became the "Last failing command" probe
// although the same command without the redirect ran and passed right after.
import { expect, test } from "bun:test";
import { deriveProbes } from "../src/context/probe-gate.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";

const call = (id: string, command: string): TranscriptItem => ({ kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, name: "run_cmd", args: { command, cwd: "." }, idGenerated: false }] });

const items: TranscriptItem[] = [
  { kind: "user_text", text: "fix the permissions tests" },
  call("c1", "bun test tests/permissions 2>&1 | head -n 200"),
  { kind: "tool_result", toolCallId: "c1", ok: false, content: "denied: cannot run an unparseable command: redirection is not supported" },
  call("c2", "bun test tests/permissions"),
  { kind: "tool_result", toolCallId: "c2", ok: true, content: JSON.stringify({ exitCode: 0, output: " 9 pass\n 0 fail\n" }) },
];

test("a command the harness refused to run is not probed as the last failing command", () => {
  const probes = deriveProbes(items);
  expect(probes.filter((p) => p.name === "failing_command" || p.name === "first_error")).toEqual([]);
});
