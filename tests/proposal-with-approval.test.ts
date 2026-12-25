import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, type LogEvent } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function readOnce(path: string, prepare?: (db: ReturnType<typeof openLog>) => void) {
  const dir = mkdtempSync(join(tmpdir(), "proposal-"));
  dirs.push(dir);
  const root = join(dir, "p");
  mkdirSync(root);
  writeFileSync(join(root, "a.txt"), "hello\n");
  const db = openLog(":memory:");
  prepare?.(db);
  const commits: string[][] = [];
  let seen = 0;
  const exec = db.exec.bind(db);
  db.exec = ((sql: string) => {
    const out = exec(sql);
    if (sql === "COMMIT") {
      const rows = db.query("SELECT kind FROM events ORDER BY id").all() as { kind: string }[];
      commits.push(rows.slice(seen).map((r) => r.kind));
      seen = rows.length;
    }
    return out;
  }) as typeof db.exec;
  let n = 0;
  const provider = createStubProvider(() =>
    n++ === 0 ? stubTurn({ calls: [{ name: "read_file", args: { path } }] }) : stubTurn({ text: "done" }));
  const graph = buildReActGraph({
    id: "r", tier: "plan", maxIterations: 3, declaredEffectClass: "read",
    planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
  });
  const out = await runGraph(db, "r", graph, { mode: "build", projectRoot: root, stateDir: join(dir, "s"), approvePlan: true, provider })
    .catch((e: unknown) => e as Error);
  const events = db.query("SELECT * FROM events ORDER BY seq").all() as LogEvent[];
  db.close();
  return { out, events, commits };
}

test("an allowed read logs its proposal and approval in one commit, before the result", async () => {
  const { events, commits } = await readOnce("a.txt");
  expect(commits.filter((c) => c.includes("tool.proposed"))).toEqual([["tool.proposed", "tool.approved"]]);
  const [proposed, approved, result] = ["tool.proposed", "tool.approved", "tool.result"].map((k) => events.find((e) => e.kind === k)!);
  expect(approved!.parent_id).toBe(proposed!.id);
  expect(JSON.parse(approved!.payload).proposalId).toBe(proposed!.id);
  expect(result!.parent_id).toBe(approved!.id);
  expect(JSON.parse(result!.payload).proposalId).toBe(proposed!.id);
});

test("a denied call still logs its proposal on its own, first", async () => {
  const { events, commits } = await readOnce("../outside.txt");
  expect(commits).toContainEqual(["tool.proposed"]);
  const proposed = events.find((e) => e.kind === "tool.proposed")!;
  expect(events.find((e) => e.kind === "tool.denied")!.parent_id).toBe(proposed.id);
  expect(events.some((e) => e.kind === "tool.approved")).toBe(false);
});

test("a refused approval write leaves no proposal and no read behind", async () => {
  const { events } = await readOnce("a.txt", (db) =>
    db.exec("CREATE TRIGGER no_approval BEFORE INSERT ON events WHEN NEW.kind = 'tool.approved' BEGIN SELECT RAISE(ABORT, 'refused'); END"));
  expect(events.some((e) => e.kind === "tool.proposed" || e.kind === "tool.result")).toBe(false);
});

test("a run logs its plan state, approval and start in one commit", async () => {
  const { events, commits } = await readOnce("a.txt");
  expect(commits.filter((c) => c.includes("plan.state"))).toEqual([["plan.state", "run.status", "run.status"]]);
  const statuses = events.filter((e) => e.kind === "run.status").map((e) => JSON.parse(e.payload).status);
  expect(statuses).toEqual(["approved", "running", "succeeded"]);
});
