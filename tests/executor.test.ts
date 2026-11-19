import { describe, test, expect } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openLog, readRun } from "../src/core/event-log.ts";
import { allowProposal, denyProposal } from "../src/executor/stub.ts";
import { runDirect } from "./direct-helper.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("executor slice", () => {
  test("allow path ends succeeded with chained result", async () => {
    const db = openLog(":memory:");
    await runDirect(db, "ok", allowProposal, { mode: "build", projectRoot: ROOT });
    const events = readRun(db, "ok");
    expect(events.map((e) => e.kind)).toEqual([
      "run.status",
      "run.status",
      "node.entered",
      "tool.proposed",
      "tool.approved",
      "tool.result",
      "node.entered",
      "run.completed",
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

  test("deny path: an unknown tool is refused before the run starts", async () => {
    const db = openLog(":memory:");
    await expect(runDirect(db, "no", denyProposal, { mode: "plan", projectRoot: ROOT })).rejects.toThrow(/unknown tool/);
    expect(readRun(db, "no")).toEqual([]);
  });

  test("denied calls answerable per run with reason", async () => {
    const db = openLog(":memory:");
    const out = await runDirect(db, "q", { tool: "read_file", args: { path: "../outside.txt" } }, { mode: "plan", projectRoot: ROOT });
    expect(out.status).toBe("failed");
    const rows = db.query("SELECT kind, payload FROM events WHERE run_id = 'q' AND kind = 'tool.denied'").all() as {
      kind: string;
      payload: string;
    }[];
    expect(rows.length).toBe(1);
    expect(JSON.parse(rows[0].payload).reason).toBeString();
  });

  test("oversized args fail closed with terminal status", async () => {
    const db = openLog(":memory:");
    await runDirect(
      db,
      "fat",
      { tool: "read_file", args: { path: "package.json", pad: "X".repeat(300000) } },
      { mode: "build", projectRoot: ROOT },
    );
    const events = readRun(db, "fat");
    expect(events.some((e) => e.kind === "run.failed")).toBe(true);
    expect(events.some((e) => e.kind === "tool.result")).toBe(false);
    const last = events[events.length - 1];
    expect(JSON.parse(last.payload)).toEqual({ status: "failed" });
  });

  test("oversized tool name fails closed before the run starts", async () => {
    const db = openLog(":memory:");
    await expect(
      runDirect(db, "fatname", { tool: "x".repeat(300000), args: {} }, { mode: "build", projectRoot: ROOT }),
    ).rejects.toThrow(/unknown tool/);
    expect(readRun(db, "fatname")).toEqual([]);
  });
});
