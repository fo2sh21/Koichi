import { describe, expect, test } from "bun:test";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { checkedGist, digitTokens } from "../src/context/gist-check.ts";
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

const retryLosing = [
  "## Goal",
  "Make the cap configurable.",
  "## Checks",
  "- `bun test tests/cap.test.ts`: 2 pass, 1 fail, `error: cap must be positive`",
  "## Next",
  "- Fix the failing test.",
].join("\n");

const retryKeeping = [
  "## Goal",
  "Make the cap configurable.",
  "## Handoff",
  "- Handoff token: RT-4e3ecabd",
  "- listen port: 55707",
  "## Checks",
  "- `bun test tests/cap.test.ts`: 2 pass, 1 fail, `error: cap must be positive`",
  "- p50_latency_ms=907",
  "## Next",
  "- Fix the failing test.",
].join("\n");

function writer(replies: string[]): { write: (i: readonly TranscriptItem[]) => Promise<string> } {
  return {
    write: async () => replies.shift()!,
  };
}

describe("retry keeps values", () => {
  test("a retry that drops one-shot values is rejected and the missing fact is attached", async () => {
    const out = await checkedGist({ items, span, pool, write: writer([first, retryLosing]).write });
    expect(out.text).toContain("RT-4e3ecabd");
    expect(out.text).toContain("55707");
    expect(out.text).toContain("p50_latency_ms=907");
    expect(out.text).toContain("error: cap must be positive");
    expect(out.record.resummarized).toBe(false);
    expect(out.record.retryLost).toEqual(expect.arrayContaining(["RT-4e3ecabd", "55707", "p50_latency_ms", "907"]));
    expect(out.record.attached).toBe(1);
  });

  test("a retry that keeps every digit token is used as is", async () => {
    const out = await checkedGist({ items, span, pool, write: writer([first, retryKeeping]).write });
    expect(out.text).toBe(retryKeeping);
    expect(out.record).toMatchObject({ resummarized: true, attached: 0 });
    expect(out.record.retryLost).toBeUndefined();
  });

  test("digitTokens requires digits, trims punctuation, and compares case-insensitively", () => {
    expect(digitTokens("hello world")).toEqual([]);
    expect(digitTokens("a1 b")).toEqual(["a1"]);
    expect(digitTokens("--foo-1--, (907).")).toEqual(["foo-1", "907"]);
    expect(digitTokens("..RT-4e3ecabd..")).toEqual(["RT-4e3ecabd"]);
    expect(digitTokens("ABC123 abc123")).toEqual(["ABC123"]);
    expect(digitTokens("7 a")).toEqual([]);
  });
});
