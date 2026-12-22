import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { applyTodoResult } from "../src/graph/engine/dispatch-todo.ts";
import { renderTail } from "../src/graph/engine/tail.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const KEY = ["sk", "proj", "SYNTH9876543210abcdef"].join("-");

test("todo tail scrubs secrets before sending the next provider request", async () => {
  const base = mkdtempSync(join(tmpdir(), "rt8m-todo-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  let turn = 0;
  const provider = createStubProvider(() => {
    turn++;
    if (turn === 1) {
      return stubTurn({
        text: "adding todo",
        calls: [{ name: "todo", args: { items: [{ content: `rotate ${KEY}`, status: "in_progress" }, { content: "run unit tests", status: "pending" }] } }],
      });
    }
    return stubTurn({ text: "done" });
  });

  const db = openLog(":memory:");
  try {
    await runGraph(db, "r-todo", buildReActGraph({ id: "r-todo", prompt: "track task" }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
    });
    expect(provider.requests.length).toBeGreaterThanOrEqual(2);
    const req2 = JSON.stringify(provider.requests[1]!.body);
    expect(req2).not.toContain(KEY);
    expect(req2).toContain("run unit tests");
  } finally {
    db.close();
  }
});

test("applyTodoResult and renderTail scrub values and preserve ordinary items", () => {
  const rc = { todo: undefined as { content: string; status: "pending" | "in_progress" | "done" }[] | undefined };
  applyTodoResult(rc as never, "todo", {
    items: [
      { content: `check ${KEY}`, status: "in_progress" },
      { content: "finish docs", status: "done" },
    ],
  });
  expect(rc.todo?.[0]?.content).toBe("check [REDACTED:VALUE]");
  expect(rc.todo?.[1]?.content).toBe("finish docs");
  expect(renderTail({ todo: [{ content: `direct ${KEY}`, status: "pending" }, { content: "keep this", status: "done" }] })).toBe(
    "Todo:\n[ ] direct [REDACTED:VALUE]\n[x] keep this",
  );
});
