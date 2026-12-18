// withTempConfig (evals/graph/arms.ts) keeps the operator file's codeGraph when the arm sets codeGraph
// (dropArmControlled) and drops it when the arm does not. So "recall" = operator codeGraph + tools,
// while "fold" = default codeGraph: the arms differ in more than the two tool flags.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withTempConfig } from "../evals/graph/arms.ts";
import { replayArmConfig } from "../evals/context/replay-arms.ts";

test("recall arm config equals fold arm config plus historyTools and contextTools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lane-d-cfg-"));
  const saved = process.env["KOICHI_USER_CONFIG"];
  process.env["KOICHI_USER_CONFIG"] = join(dir, "user.json");
  try {
    const operator = join(dir, "operator.json");
    writeFileSync(operator, JSON.stringify({ codeGraph: { staleReads: true, carryReads: true, outlineFirstRead: false } }));
    const read = (arm: "fold" | "recall") => withTempConfig(replayArmConfig(arm, "C:/h"), async (p) => JSON.parse(readFileSync(p, "utf8")), operator);
    const fold = await read("fold");
    const recall = await read("recall");
    console.log("fold codeGraph:", JSON.stringify(fold.codeGraph), " recall codeGraph:", JSON.stringify(recall.codeGraph));
    expect(recall.codeGraph).toEqual({ ...(fold.codeGraph ?? {}), historyTools: true, contextTools: true });
  } finally {
    if (saved === undefined) delete process.env["KOICHI_USER_CONFIG"];
    else process.env["KOICHI_USER_CONFIG"] = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});
