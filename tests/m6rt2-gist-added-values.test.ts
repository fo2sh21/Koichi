import { expect, test } from "bun:test";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { checkedGist } from "../src/context/gist-check.ts";
import { buildSourcePool } from "../src/context/source-check.ts";

const call = (id: string, name: string, args: unknown): TranscriptItem => ({ kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, name, args, idGenerated: false }] });
const result = (id: string, content: unknown): TranscriptItem => ({ kind: "tool_result", toolCallId: id, ok: true, content: JSON.stringify(content) });

const items: TranscriptItem[] = [
  { kind: "user_text", text: "make the cap configurable" },
  call("r1", "read_file", { path: "BRIEF.md" }),
  result("r1", "Handoff token: RT-4e3ecabd\nlisten port: 55707\nThe cap must be configurable."),
  call("c1", "run_cmd", { command: "bun test tests/cap.test.ts" }),
  result("c1", { exitCode: 1, output: "error: cap must be positive\np50_latency_ms=907\n2 pass\n1 fail" }),
];
const pool = buildSourcePool([], items);
const span = { seqFrom: 3, seqTo: 9 };

const first = [
  "## Goal",
  "Make the cap configurable.",
  "## Handoff",
  "- Handoff token: RT-4e3ecabd",
  "- listen port: 55707",
  "## Checks",
  "- `bun test tests/cap.test.ts`: 2 pass, 1 fail",
  "- p50_latency_ms=907",
  "## Next",
  "- Fix the failing test.",
].join("\n");

const retryInventing = [
  "## Goal",
  "Make the cap configurable.",
  "## Handoff",
  "- Handoff token: RT-4e3ecabd",
  "- listen port: 55707",
  "## Checks",
  "- `bun test tests/cap.test.ts`: 2 pass, 1 fail",
  "- p50_latency_ms=907",
  "- p99_latency_ms=12345",
  "- backup port 99999",
  "## Next",
  "- Fix the failing test.",
].join("\n");

function writer(replies: string[]): { write: (i: readonly TranscriptItem[]) => Promise<string> } {
  return { write: async () => replies.shift()! };
}

test("a retry that invents digit-bearing values is not accepted as-is", async () => {
  const out = await checkedGist({ items, span, pool, write: writer([first, retryInventing]).write });
  expect(out.record.resummarized).toBe(false);
  expect(out.text).not.toContain("12345");
  expect(out.text).not.toContain("99999");
});
