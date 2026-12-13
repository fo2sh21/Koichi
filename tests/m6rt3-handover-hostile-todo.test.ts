import { expect, test } from "bun:test";
import { openLog, startRun } from "../src/core/event-log.ts";
import { appendHandover, buildHandoverSeed } from "../src/core/handover.ts";
import type { TodoItem } from "../src/tools/todo.ts";

function hostileItems(): TodoItem[] {
  const items: TodoItem[] = [];
  for (let i = 0; i < 51; i++) {
    items.push({ content: `task-${i}-` + "x".repeat(400), status: i < 2 ? "in_progress" : "pending" });
  }
  return items;
}

test("handover seed rejects hostile prior-handover todo fields", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r1");
    appendHandover(
      db,
      "r1",
      "r0",
      {
        items: [],
        readSet: {},
        modelWritten: [],
        todo: hostileItems(),
        activeToolsets: [],
        compactionSessionId: null,
        fromPin: null,
      },
      { snapshotHash: "h", registryVersion: null },
    );
    const seed = buildHandoverSeed(db, "r1");
    const todo = seed.todo ?? [];
    expect(todo.length).toBeLessThanOrEqual(50);
    for (const t of todo) expect(t.content.length).toBeLessThanOrEqual(300);
    expect(todo.filter((t) => t.status === "in_progress").length).toBeLessThanOrEqual(1);
  } finally {
    db.close();
  }
});
