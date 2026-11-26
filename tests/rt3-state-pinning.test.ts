import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, readRun, setRunStatus, startRun, sweepOrphans } from "../src/core/event-log.ts";
import { findOpenEffectApprovals } from "../src/core/open-approvals.ts";
import { closeOpenToolCalls } from "../src/graph/engine/outcomes.ts";
import { runRewind } from "../src/daemon/sessions/commands.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";

function runningWriteRun(db: ReturnType<typeof openLog>, runId: string): void {
  startRun(db, runId);
  setRunStatus(db, runId, "approved", "kernel");
  setRunStatus(db, runId, "running", "kernel");
}

describe("rt3 state pinning", () => {
  test("open-approval scan keeps only unclosed effect-bearing approvals", () => {
    const db = openLog(":memory:");
    try {
      runningWriteRun(db, "scan");
      const openProp = appendEvent(db, "scan", "tool.proposed", { tool: "write_file" }, { actor: "model" });
      appendEvent(
        db,
        "scan",
        "tool.approved",
        { proposalId: openProp.id, tool: "write_file", tier: "write", effectClass: "file_write" },
        { parentId: openProp.id, actor: "kernel" },
      );
      const readProp = appendEvent(db, "scan", "tool.proposed", { tool: "read_file" }, { actor: "model" });
      appendEvent(
        db,
        "scan",
        "tool.approved",
        { proposalId: readProp.id, tool: "read_file", tier: "read", effectClass: "read" },
        { parentId: readProp.id, actor: "kernel" },
      );
      const closedProp = appendEvent(db, "scan", "tool.proposed", { tool: "write_file" }, { actor: "model" });
      appendEvent(
        db,
        "scan",
        "tool.approved",
        { proposalId: closedProp.id, tool: "write_file", tier: "write", effectClass: "file_write" },
        { parentId: closedProp.id, actor: "kernel" },
      );
      appendEvent(
        db,
        "scan",
        "tool.result",
        { proposalId: closedProp.id, tool: "write_file", ok: true },
        { parentId: closedProp.id, actor: "kernel" },
      );
      const rows = db
        .query("SELECT id, parent_id, kind, payload FROM events WHERE run_id = 'scan' ORDER BY seq ASC")
        .all() as { id: number; parent_id: number | null; kind: string; payload: string }[];
      const open = findOpenEffectApprovals(rows);
      expect(open.length).toBe(1);
      expect(open[0].proposalId).toBe(openProp.id);
      expect(open[0].tool).toBe("write_file");
    } finally {
      db.close();
    }
  });

  test("sweep leaves read-only approvals without unconfirmed_effect", () => {
    const db = openLog(":memory:");
    try {
      runningWriteRun(db, "read-only");
      const prop = appendEvent(db, "read-only", "tool.proposed", { tool: "read_file" }, { actor: "model" });
      appendEvent(
        db,
        "read-only",
        "tool.approved",
        { proposalId: prop.id, tool: "read_file", tier: "read", effectClass: "read" },
        { parentId: prop.id, actor: "kernel" },
      );
      const swept = sweepOrphans(db, undefined, {});
      expect(swept).toEqual(["read-only"]);
      const events = readRun(db, "read-only");
      const kinds = events.map((e) => e.kind);
      expect(events.some((e) => e.kind === "run.status" && JSON.parse(e.payload).status === "interrupted")).toBe(true);
      expect(kinds).not.toContain("unconfirmed_effect");
    } finally {
      db.close();
    }
  });

  test("closeOpenToolCalls keeps tool.result for never-approved proposals", () => {
    const db = openLog(":memory:");
    try {
      runningWriteRun(db, "never-approved");
      const prop = appendEvent(
        db,
        "never-approved",
        "tool.proposed",
        { tool: "write_file", nodeId: "n1" },
        { actor: "model" },
      );
      closeOpenToolCalls(db, "never-approved");
      const events = readRun(db, "never-approved");
      const result = events.find((e) => e.kind === "tool.result");
      expect(result).toBeDefined();
      expect(JSON.parse(result!.payload)).toMatchObject({ proposalId: prop.id, reason: "interrupted" });
      expect(events.some((e) => e.kind === "unconfirmed_effect")).toBe(false);
    } finally {
      db.close();
    }
  });

  test("closeOpenToolCalls marks an executing approved tool unconfirmed instead of a result", () => {
    const db = openLog(":memory:");
    try {
      runningWriteRun(db, "executing");
      const prop = appendEvent(db, "executing", "tool.proposed", { tool: "write_file" }, { actor: "model" });
      const app = appendEvent(
        db,
        "executing",
        "tool.approved",
        { proposalId: prop.id, tool: "write_file", tier: "write", effectClass: "file_write" },
        { parentId: prop.id, actor: "kernel" },
      );
      closeOpenToolCalls(db, "executing");
      const events = readRun(db, "executing");
      const unconfirmed = events.filter((e) => e.kind === "unconfirmed_effect");
      expect(unconfirmed.length).toBe(1);
      expect(JSON.parse(unconfirmed[0].payload)).toMatchObject({ approvedEventId: app.id, proposalId: prop.id });
      expect(unconfirmed[0].parent_id).toBe(app.id);
      expect(events.some((e) => e.kind === "tool.result")).toBe(false);
    } finally {
      db.close();
    }
  });

  test("closeOpenToolCalls keeps tool.result for read-effect approvals", () => {
    const db = openLog(":memory:");
    try {
      runningWriteRun(db, "read-exec");
      const prop = appendEvent(db, "read-exec", "tool.proposed", { tool: "read_file" }, { actor: "model" });
      appendEvent(
        db,
        "read-exec",
        "tool.approved",
        { proposalId: prop.id, tool: "read_file", tier: "read", effectClass: "read" },
        { parentId: prop.id, actor: "kernel" },
      );
      closeOpenToolCalls(db, "read-exec");
      const events = readRun(db, "read-exec");
      expect(events.some((e) => e.kind === "tool.result")).toBe(true);
      expect(events.some((e) => e.kind === "unconfirmed_effect")).toBe(false);
    } finally {
      db.close();
    }
  });

  test("runRewind refuses while a turn is running and stays usable when idle", async () => {
    const db = openLog(":memory:");
    try {
      const liveDeps = {
        db,
        sessions: {
          get: () => ({ turn: { runId: "live-run" } }),
          runIds: () => [],
        },
      } as unknown as Parameters<typeof runRewind>[0];
      const liveErr = await runRewind(liveDeps, "s1", "1").then(
        () => null,
        (e: unknown) => e as { message: string; code: number },
      );
      expect(liveErr).not.toBeNull();
      expect(liveErr!.message).toContain("turn is running");
      expect(liveErr!.code).toBe(ERROR_CODES.invalid_state);
      const idleDeps = {
        db,
        sessions: {
          get: () => ({ turn: null, projectRoot: "/tmp", sessionId: "s1" }),
          runIds: () => [],
        },
      } as unknown as Parameters<typeof runRewind>[0];
      const idleErr = await runRewind(idleDeps, "s1", "999").then(
        () => null,
        (e: unknown) => e as { message: string; code: number },
      );
      expect(idleErr).not.toBeNull();
      expect(idleErr!.message).toContain("unknown checkpoint");
      expect(idleErr!.code).toBe(ERROR_CODES.invalid_params);
    } finally {
      db.close();
    }
  });
});
