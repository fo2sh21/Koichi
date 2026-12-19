import { describe, expect, test } from "bun:test";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { checkedGist } from "../src/context/gist-check.ts";
import { deriveProbes, FACTS_HEADING } from "../src/context/probe-gate.ts";
import { buildSourcePool } from "../src/context/source-check.ts";

const call = (id: string, name: string, args: unknown): TranscriptItem => ({ kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, name, args, idGenerated: false }] });
const result = (id: string, content: unknown): TranscriptItem => ({ kind: "tool_result", toolCallId: id, ok: true, content: typeof content === "string" ? content : JSON.stringify(content) });
const span = { seqFrom: 1, seqTo: 8 };

function writer(replies: string[]): { write: (i: readonly TranscriptItem[]) => Promise<string>; calls: (readonly TranscriptItem[])[] } {
  const calls: (readonly TranscriptItem[])[] = [];
  return {
    calls,
    write: async (i) => {
      calls.push(i);
      return replies.shift()!;
    },
  };
}

describe("gist retry scope", () => {
  test("only tests and next_step missing skips retry and attaches both facts", async () => {
    const items: TranscriptItem[] = [
      { kind: "user_text", text: "update the timeout config" },
      call("t1", "todo", { items: [{ content: "add timeout regression test", status: "pending" }] }),
      result("t1", "ok"),
      call("e1", "edit_file", { path: "src/timeout.ts" }),
      result("e1", { path: "src/timeout.ts" }),
      call("c1", "run_cmd", { command: "bun test tests/timeout.test.ts" }),
      result("c1", { exitCode: 0, output: " 3 pass\n 0 fail\n" }),
    ];
    const pool = buildSourcePool([], items);
    const first = "## Goal\nUpdate the timeout config.\n## Done\n- Edited src/timeout.ts.\n## Next\n- Continue with verification.";
    const w = writer([first, first]);
    const out = await checkedGist({ items, span, pool, write: w.write });
    expect(w.calls).toHaveLength(1);
    expect(out.record).toMatchObject({ resummarized: false, attached: 2 });
    expect(out.record.retryLost).toBeUndefined();
    expect(out.record.retryAdded).toBeUndefined();
    expect(out.text).toBe(
      `${first}\n\n${FACTS_HEADING}\n- Tests in the last counted run: 3 pass, 0 fail\n- Next step from the todo list: add timeout regression test`,
    );
  });

  test("a missing file probe retries once", async () => {
    const items: TranscriptItem[] = [
      { kind: "user_text", text: "update the timeout config" },
      call("e1", "edit_file", { path: "src/timeout.ts" }),
      result("e1", { path: "src/timeout.ts" }),
    ];
    const pool = buildSourcePool([], items);
    const first = "## Goal\nUpdate the timeout config.\n## Done\n- Updated the config.";
    const retry = "## Goal\nUpdate the timeout config.\n## Files touched\n- src/timeout.ts";
    const w = writer([first, retry]);
    const out = await checkedGist({ items, span, pool, write: w.write });
    expect(w.calls).toHaveLength(2);
    expect(out.record).toMatchObject({ resummarized: true, attached: 0 });
    expect(out.text).toBe(retry);
  });

  test("a missing value probe from a read .yaml file retries once", async () => {
    const jsonItems: TranscriptItem[] = [
      { kind: "user_text", text: "read config and summarize" },
      call("r1", "read_file", { path: "config/.handoff.yaml" }),
      result("r1", { path: "config/.handoff.yaml", content: "db:\n  pool_max: 2338\ncache_ttl_seconds: 5263\n" }),
    ];
    const pool = buildSourcePool([], jsonItems);
    const first = "## Goal\nSummarize config.\n## Done\n- Read config/.handoff.yaml.";
    const retry = "## Goal\nSummarize config.\n## Done\n- Read config/.handoff.yaml: pool_max=2338, cache_ttl_seconds=5263.";
    const w = writer([first, retry]);
    const out = await checkedGist({ items: jsonItems, span, pool, write: w.write });
    expect(w.calls).toHaveLength(2);
    expect(out.record).toMatchObject({ resummarized: true, attached: 0 });
    expect(out.text).toBe(retry);

    const plainItems: TranscriptItem[] = [
      call("r1", "read_file", { path: "settings.yaml" }),
      result("r1", "retries: 4\ntimeout_ms: 900\n"),
    ];
    expect(deriveProbes(plainItems).filter((p) => p.name === "value").map((p) => p.value)).toEqual(["retries=4", "timeout_ms=900"]);
  });

  test("reading a .ts source file yields no value probes", () => {
    const items: TranscriptItem[] = [
      call("r1", "read_file", { path: "src/server.ts" }),
      result("r1", { path: "src/server.ts", content: "const cfg = { pool_max: 2338, retries: 4 };\nconst port = 8080;\n" }),
    ];
    expect(deriveProbes(items).filter((p) => p.name === "value")).toEqual([]);
  });
});
