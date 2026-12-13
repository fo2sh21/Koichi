import { expect, test } from "bun:test";
import { checkedGist } from "../src/context/gist-check.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";

test("gist retry reformatting a logged number does not count as loss", async () => {
  const items: TranscriptItem[] = [
    {
      kind: "assistant",
      text: "editing",
      reasoning: [],
      toolCalls: [{ id: "c1", idGenerated: true, name: "write_file", args: { path: "src/app.ts" } }],
    },
    { kind: "tool_result", toolCallId: "c1", ok: true, content: "{}" },
  ];
  const pool = { text: "write src/app.ts\nrun log order 1000 ok", approvals: "", userApprovals: [] as string[] };
  const first = "work is done\nsum over order 1000 confirmed in the log";
  const retry = "work is done\ntouched src/app.ts\nsum over order 1,000 confirmed in the log";
  const calls: string[] = [];
  const write = async () => {
    calls.push([first, retry][calls.length] ?? retry);
    return calls.at(-1) as string;
  };

  const result = await checkedGist(
    { items, span: { seqFrom: 1, seqTo: 2 }, pool, write },
  );

  expect(result.record.retryLost ?? []).toEqual([]);
  expect(result.record.resummarized ?? false).toBe(true);
  expect(result.text).toBe(retry);
});
