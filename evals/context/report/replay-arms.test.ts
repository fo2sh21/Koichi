import { describe, expect, test } from "bun:test";
import { fromReplay, normalize, parseJsonl } from "./rows.ts";
import { pairArms } from "./summary.ts";
import { render } from "./render.ts";

const NEW_ARMS = ["stale", "clean", "breaks", "gist", "trims", "best"];
const ARMS_OPT = ["fold", "stale", "clean", "breaks", "gist", "trims", "best"];

const successLine = (turnRunId: string, arm: string, rep: number, over: Record<string, unknown> = {}) => ({
  tag: `${turnRunId}-${arm}-${rep}`,
  turnRunId,
  arm,
  rep,
  checkpointSeq: 700 + rep,
  success: true,
  wallMs: 60_000,
  modelCalls: 50,
  toolCalls: 80,
  tokensIn: 1_000_000,
  peakTokensIn: 86_000,
  costUsd: 0.05,
  compactions: 1,
  historyCalls: 0,
  readsAfterFold: 0,
  rereadsAfterFold: 0,
  ...over,
});

describe("replay new arms", () => {
  test("success lines keep arm name and unit", () => {
    for (const arm of NEW_ARMS) {
      const line = successLine("fcbe38ea61ab1e21-t1", arm, 1);
      const direct = fromReplay(line);
      expect(direct).toMatchObject({ arm, unit: "fcbe38ea61ab1e21-t1", rep: 1, success: true });
      const [row] = normalize(parseJsonl(JSON.stringify(line)));
      expect(row).toMatchObject({ source: "replay", arm, unit: "fcbe38ea61ab1e21-t1", rep: 1, success: true });
    }
  });

  test("error tags parse arm, unit and rep", () => {
    const rows = normalize(
      parseJsonl(
        [
          JSON.stringify({ tag: "fcbe38ea61ab1e21-t1-breaks-0", error: "boom" }),
          JSON.stringify({ tag: "8d438438e7cced1e-t1-best-2", error: "bust" }),
        ].join("\n"),
      ),
    );
    expect(rows[0]).toMatchObject({ arm: "breaks", unit: "fcbe38ea61ab1e21-t1", rep: 0, error: "boom", success: null });
    expect(rows[1]).toMatchObject({ arm: "best", unit: "8d438438e7cced1e-t1", rep: 2, error: "bust", success: null });
  });

  test("pairArms pairs fold with trims and gist by unit and rep", () => {
    const rows = normalize([
      successLine("u1-t1", "fold", 0, { modelCalls: 60 }),
      successLine("u1-t1", "trims", 0, { modelCalls: 40 }),
      successLine("u1-t1", "fold", 1, { modelCalls: 70 }),
      successLine("u1-t1", "trims", 1, { modelCalls: 50 }),
      successLine("u2-t1", "fold", 0, { modelCalls: 60 }),
      successLine("u1-t1", "gist", 0, { modelCalls: 30 }),
      successLine("u1-t1", "gist", 1, { modelCalls: 35 }),
      successLine("u3-t1", "gist", 0, { modelCalls: 30 }),
    ]);
    const pt = pairArms(rows, "fold", "trims", { resamples: 200 });
    expect([pt.pairs, pt.droppedA, pt.droppedB]).toEqual([2, 1, 0]);
    expect(pt.diffs.find((d) => d.metric === "modelCalls")!.interval.mean).toBe(-20);
    const pg = pairArms(rows, "fold", "gist", { resamples: 200 });
    expect([pg.pairs, pg.droppedA, pg.droppedB]).toEqual([2, 1, 1]);
    expect(pg.diffs.find((d) => d.metric === "modelCalls")!.interval.mean).toBe(-32.5);
  });

  test("rendered report names every arm and pairs each against fold", () => {
    const lines = ["fcbe38ea61ab1e21-t1", "8d438438e7cced1e-t1"].flatMap((unit) =>
      ARMS_OPT.map((arm, i) => successLine(unit, arm, 0, { modelCalls: 50 + i })),
    );
    const text = render(normalize(lines), { arms: ARMS_OPT, resamples: 200 });
    for (const arm of ARMS_OPT) {
      expect(text).toContain(`| ${arm} |`);
    }
    for (const arm of ARMS_OPT.slice(1)) {
      expect(text).toContain(`Paired ${arm} − fold`);
    }
  });
});
