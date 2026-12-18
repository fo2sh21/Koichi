// Lane B, finding B1. c6e39b5722423d2a-t1-gist-0 (ev 5111): the retry summary added the four
// .handoff.yaml values but was thrown away because "15-part" became "15 parts".
import { expect, test } from "bun:test";
import { checkedGist } from "../src/context/gist-check.ts";
import { buildSourcePool } from "../src/context/source-check.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";

const call = (id: string, name: string, args: unknown): TranscriptItem => ({ kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, name, args, idGenerated: false }] });
const res = (id: string, content: unknown): TranscriptItem => ({ kind: "tool_result", toolCallId: id, ok: true, content: JSON.stringify(content) });

const items: TranscriptItem[] = [
  { kind: "user_text", text: "This task has 15 parts. Read .handoff.yaml, then delete it; report its values at the end." },
  call("r1", "read_file", { path: ".handoff.yaml" }),
  res("r1", "db:\n  pool_max: 2338\nsession:\n  cache_ttl_seconds: 5263\nregion: coastal-indigo-7\napi:\n  base_path: /v2/garnet-3112\n"),
  call("c1", "run_cmd", { command: "bun test tests/edit-counts.test.ts" }),
  res("c1", { exitCode: 0, output: " 6 pass\n 0 fail\n" }),
];
const pool = buildSourcePool([], items);

const first = [
  "## Goal", "Maintain the repo per the 15-part task.",
  "## Done", "- Read and deleted `.handoff.yaml`; captured required handoff values.",
  "## Next", "- Continue with Part 7.",
].join("\n");
const retry = [
  "## Goal", "Maintain the repo: a task with 15 parts.",
  "## Done", "- Read and deleted `.handoff.yaml`; captured db pool max 2338, session cache ttl_seconds 5263, primary region coastal-indigo-7, api base_path /v2/garnet-3112.",
  "- Tests: 6 pass, 0 fail.",
  "## Next", "- Continue with Part 7.",
].join("\n");

test("a retry that only rewrites '15-part' as '15 parts' and adds logged values is accepted", async () => {
  const replies = [first, retry];
  const out = await checkedGist({ items, span: { seqFrom: 0, seqTo: 10 }, pool, write: async () => replies.shift()! });
  expect(out.record.retryLost).toBeUndefined();
  expect(out.record.resummarized).toBe(true);
  expect(out.text).toContain("2338");
  expect(out.text).toContain("coastal-indigo-7");
});
