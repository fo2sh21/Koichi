import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { canonicalJson } from "../src/core/jcs.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { GOLDEN_PATH, replayFold, serializeReplay, type FoldReplay } from "./m6f-replay.ts";

// A failure means compaction changed what it sends or records. Run `bun scripts/regen-m6f-golden.ts` to see the diff; accept it with --write only when the change is intended.

const goldenText = readFileSync(GOLDEN_PATH, "utf8");
const golden = JSON.parse(goldenText) as FoldReplay;

describe("m6f fold replay", () => {
  test("the compaction request and fold record match the golden byte for byte", async () => {
    const first = serializeReplay(await replayFold());
    const second = serializeReplay(await replayFold());
    expect(second).toBe(first);
    expect(first).toBe(goldenText);
  });

  test("the golden request is the one that was hashed and logged", () => {
    const hash = sha256Hex(canonicalJson(golden.request.body));
    expect(golden.request.sha256).toBe(hash);
    expect((golden.record.modelRequest as { requestHash: string }[]).map((m) => m.requestHash)).toEqual([hash]);
  });

  test("the fold kept the head message and replaced the middle with one summary", () => {
    const live = golden.record.live as { item: { kind: string; text?: string } }[];
    expect(live[0]!.item.kind).toBe("user_text");
    expect(live[1]!.item.kind).toBe("summary");
    expect(live[1]!.item.text).toContain("Never run npm or npx here.");
    expect(live.filter((l) => l.item.kind === "summary")).toHaveLength(1);
  });
});
