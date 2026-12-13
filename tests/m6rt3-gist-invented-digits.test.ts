import { expect, test } from "bun:test";
import { checkedGist } from "../src/context/gist-check.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";

test("gist retry inventing digits hidden inside a logged number is rejected", async () => {
  const items: TranscriptItem[] = [
    {
      kind: "assistant",
      text: "editing",
      reasoning: [],
      toolCalls: [{ id: "c1", idGenerated: true, name: "write_file", args: { path: "src/app.ts" } }],
    },
    { kind: "tool_result", toolCallId: "c1", ok: true, content: "{}" },
  ];
  const pool = { text: "tool output order 12345 ok", approvals: "", userApprovals: [] as string[] };
  const first = "work is done\nbuild number 12345 green\nno other changes";
  const retry =
    "work is done\nbuild number 12345 green\ntouched app.ts for the fix\nerror code 234 remains";
  const calls: string[] = [];
  const write = async () => {
    calls.push([first, retry][calls.length] ?? retry);
    return calls.at(-1) as string;
  };

  const result = await checkedGist(
    { items, span: { seqFrom: 1, seqTo: 2 }, pool, write },
  );

  expect(result.record.retryAdded ?? []).toContain("234");
  expect(result.record.resummarized ?? false).toBe(false);
  expect(result.text.includes("error code 234")).toBe(false);
});
