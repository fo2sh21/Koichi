import { expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { buildHandoverSeed } from "../src/core/handover.ts";

test("handover seed ignores todo results without an explicit ok:true", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r1");
    const prop = appendEvent(db, "r1", "tool.proposed", { nodeId: "loop-1", tool: "todo", args: { items: [{ content: "Unconfirmed", status: "pending" }] } }, { actor: "model" });
    appendEvent(
      db,
      "r1",
      "tool.result",
      { nodeId: "loop-1", proposalId: prop.id, tool: "todo" },
      { actor: "tool" },
    );
    const seed = buildHandoverSeed(db, "r1");
    expect(seed.todo).toEqual([]);
  } finally {
    db.close();
  }
});
