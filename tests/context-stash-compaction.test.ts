import { describe, expect, test } from "bun:test";
import { compact, measureLive } from "../src/context/compaction.ts";
import { liveRows } from "../src/context/mask.ts";
import { applyStashes } from "../src/context/recall/stash.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { contextExpandTool, contextFoldTool } from "../src/tools/context.ts";
import { call, userSays } from "./recall-helpers.ts";

function setup() {
  const db = openLog(":memory:");
  startRun(db, "r");
  userSays(db, "r", "fix the importer");
  const ctx = { projectRoot: ".", runId: "r", log: db };
  const a = call(db, "r", "c1", "read_file", { path: "big.csv" }, { content: `BIGFILE_TOKEN ${"row,".repeat(4000)}` });
  const args = { handle: `o${a}`, label: "the big csv" };
  const out = contextFoldTool.run(args, ctx);
  call(db, "r", "c2", "context_fold", args, out);
  call(db, "r", "c3", "run_cmd", { command: "bun test" }, { exitCode: 0, stdout: "ok" });
  return { db, ctx, a };
}

function deps(db: ReturnType<typeof openLog>, target: number, summarized: string[]) {
  return {
    prefixBytes: "",
    target,
    mask: { keepTurns: 1, minChars: 100_000 },
    summarize: async () => {
      summarized.push("called");
      return "summary";
    },
    stash: () => applyStashes(db, "r").seq,
  };
}

describe("stashes at a compaction point", () => {
  test("a stash that reaches the target avoids the summary", async () => {
    const { db, ctx, a } = setup();
    try {
      const before = measureLive(db, "r", "");
      const summarized: string[] = [];
      const res = await compact(db, "r", deps(db, before - 2_000, summarized));
      expect(summarized).toEqual([]);
      expect(res.underTarget).toBe(true);
      expect(res.steps.map((s) => s.strategy)).toEqual(["stash"]);
      expect(res.steps[0]!.tokensBefore).toBe(before);
      expect(res.steps[0]!.tokensAfter).toBeLessThan(before - 2_000);
      expect(liveRows(db, "r").some((r) => r.item.kind === "tool_result" && r.item.content.includes(`context_expand("o${a}")`))).toBe(true);
      const x = contextExpandTool.run({ handle: `o${a}` }, ctx) as { content: string };
      expect(x.content).toContain("BIGFILE_TOKEN");
    } finally {
      db.close();
    }
  });

  test("a stash that falls short is followed by the summary", async () => {
    const { db } = setup();
    try {
      const summarized: string[] = [];
      const res = await compact(db, "r", deps(db, 50, summarized));
      expect(summarized).toEqual(["called"]);
      expect(res.steps[0]!.strategy).toBe("stash");
      expect(res.steps.some((s) => s.strategy === "summarize")).toBe(true);
    } finally {
      db.close();
    }
  });

  test("the reported tokens credit the stash against a larger provider count", async () => {
    const { db } = setup();
    try {
      const live = measureLive(db, "r", "");
      const res = await compact(db, "r", { ...deps(db, live, []), initialTokens: live + 500 });
      const step = res.steps[0]!;
      expect(step.strategy).toBe("stash");
      expect(step.tokensBefore).toBe(live + 500);
      expect(step.tokensAfter).toBe(measureLive(db, "r", "") + 500);
    } finally {
      db.close();
    }
  });
});
