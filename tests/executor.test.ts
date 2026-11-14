import { describe, test, expect } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runSlice } from "../src/executor/executor.ts";
import { allowProposal, denyProposal } from "../src/executor/stub.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("executor slice", () => {
  test("allow path ends succeeded with chained result", () => {
    const db = openLog(":memory:");
    runSlice(db, "ok", allowProposal, { mode: "build", projectRoot: ROOT });
    const events = readRun(db, "ok");
    expect(events.map((e) => e.kind)).toEqual([
      "run.status",
      "tool.proposed",
      "tool.approved",
      "run.status",
      "tool.result",
      "run.status",
    ]);
    const result = events.find((e) => e.kind === "tool.result")!;
    const proposed = events.find((e) => e.kind === "tool.proposed")!;
    const approved = events.find((e) => e.kind === "tool.approved")!;
    expect(proposed.parent_id).toBeNull();
    expect(approved.parent_id).toBe(proposed.id);
    expect(result.parent_id).toBe(approved.id);
    expect(JSON.parse(result.payload)).toMatchObject({ tool: "read_file", ok: true });
    expect(JSON.parse(approved.payload)).toMatchObject({ tool: "read_file", args: { path: "package.json" } });
    const statuses = events.filter((e) => e.kind === "run.status").map((e) => JSON.parse(e.payload).status);
    expect(statuses).toEqual(["approved", "running", "succeeded"]);
    const last = events[events.length - 1];
    expect(JSON.parse(last.payload)).toEqual({ status: "succeeded" });
  });

  test("deny path records reason and ends failed", () => {
    const db = openLog(":memory:");
    runSlice(db, "no", denyProposal, { mode: "plan", projectRoot: ROOT });
    const events = readRun(db, "no");
    const denied = events.find((e) => e.kind === "tool.denied")!;
    expect(JSON.parse(denied.payload).reason).toContain("unknown tool");
    expect(events.some((e) => e.kind === "tool.result")).toBe(false);
    const last = events[events.length - 1];
    expect(JSON.parse(last.payload)).toEqual({ status: "failed" });
  });

  test("denied calls answerable per run with reason", () => {
    const db = openLog(":memory:");
    runSlice(db, "q", denyProposal, { mode: "plan", projectRoot: ROOT });
    const rows = db.query("SELECT kind, payload FROM events WHERE run_id = 'q' AND kind = 'tool.denied'").all() as {
      kind: string;
      payload: string;
    }[];
    expect(rows.length).toBe(1);
    expect(JSON.parse(rows[0].payload).reason).toBeString();
  });

  test("oversized args fail closed with terminal status", () => {
    const db = openLog(":memory:");
    runSlice(
      db,
      "fat",
      { tool: "read_file", args: { path: "package.json", pad: "X".repeat(300000) } },
      { mode: "build", projectRoot: ROOT },
    );
    const events = readRun(db, "fat");
    expect(events.some((e) => e.kind === "tool.denied")).toBe(true);
    const last = events[events.length - 1];
    expect(JSON.parse(last.payload)).toEqual({ status: "failed" });
  });

  test("oversized tool name fails closed with terminal status", () => {
    const db = openLog(":memory:");
    runSlice(db, "fatname", { tool: "x".repeat(300000), args: {} }, { mode: "build", projectRoot: ROOT });
    const events = readRun(db, "fatname");
    expect(events.some((e) => e.kind === "tool.denied")).toBe(true);
    const last = events[events.length - 1];
    expect(JSON.parse(last.payload)).toEqual({ status: "failed" });
  });
});
