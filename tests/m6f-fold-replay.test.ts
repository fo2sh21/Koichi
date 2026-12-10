import { describe, expect, test } from "bun:test";
import { canonicalJson } from "../src/core/jcs.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { ARMS, readGoldenText, replayAll, serializeGolden, type FoldGolden } from "./m6f-replay.ts";

// A failure means compaction changed what it sends or records. Run `bun scripts/regen-m6f-golden.ts` to see the diff; accept it with --write only when the change is intended.

const goldenText = readGoldenText();
const golden = JSON.parse(goldenText) as FoldGolden;
type Live = { item: { kind: string; text?: string } }[];

describe("m6f fold replay", () => {
  test("the compaction requests and fold records match the golden byte for byte", async () => {
    const first = serializeGolden(await replayAll());
    const second = serializeGolden(await replayAll());
    expect(second).toBe(first);
    expect(first).toBe(goldenText);
  });

  for (const arm of ARMS) {
    test(`${arm}: the golden request is the one that was hashed and logged`, () => {
      const hash = sha256Hex(canonicalJson(golden[arm].request.body));
      expect(golden[arm].request.sha256).toBe(hash);
      expect((golden[arm].record.modelRequest as { requestHash: string }[]).map((m) => m.requestHash)).toEqual([hash]);
    });

    test(`${arm}: the head message stays and the middle becomes one summary`, () => {
      const live = golden[arm].record.live as Live;
      expect(live[0]!.item.kind).toBe("user_text");
      expect(live[1]!.item.kind).toBe("summary");
      expect(live.filter((l) => l.item.kind === "summary")).toHaveLength(1);
    });
  }

  test("only the history-tools arm carries fold cards built from the tool events", () => {
    const summary = (arm: keyof FoldGolden) => (golden[arm].record.live as Live)[1]!.item.text!;
    expect(summary("plain")).not.toContain("<fold-cards>");
    expect(summary("cards")).toContain("<fold-cards>");
    expect(summary("cards")).toContain("src/money.ts");
    expect(summary("cards")).toContain("bun test src");
  });
});
