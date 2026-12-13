import { expect, test } from "bun:test";
import { capEventOutput } from "../src/graph/engine/event-output-cap.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { formatProposalArgsForLog } from "../src/tools/write_file.ts";

test("huge non-write_file tool args do not kill the proposal write", () => {
  const db = openLog(":memory:");
  const runId = "r3-b1";
  startRun(db, runId);

  const big = "x".repeat(300_000);
  const formatted = formatProposalArgsForLog("run_cmd", { command: big });
  const payloadBytes = Buffer.byteLength(JSON.stringify({ args: formatted.logArgs }), "utf8");
  expect(payloadBytes).toBeLessThanOrEqual(262_144);

  expect(() =>
    appendEvent(
      db,
      runId,
      "tool.proposed",
      { nodeId: "n1", tool: "run_cmd", args: formatted.logArgs },
      { actor: "model" },
    ),
  ).not.toThrow();

  const capped = capEventOutput(db, { output: big });
  expect(Buffer.byteLength(JSON.stringify(capped), "utf8")).toBeLessThanOrEqual(262_144);
});
