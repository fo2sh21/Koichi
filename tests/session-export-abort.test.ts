import { describe, expect, test } from "bun:test";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { streamSessionExport, type ExportDeps } from "../src/daemon/sessions/export.ts";

function setup() {
  const db = openLog(":memory:");
  const runId = "run-export-abort";
  startRun(db, runId);
  const sent: Array<{ method: string; params: unknown }> = [];
  return { db, runId, sent };
}

function depsFor(
  db: ReturnType<typeof openLog>,
  sent: Array<{ method: string; params: unknown }>,
  isClosed: () => boolean,
  onSend?: () => void,
): ExportDeps {
  return {
    db,
    send: (method, params) => {
      sent.push({ method, params });
      onSend?.();
    },
    isClosed,
    bufferedBytes: () => 0,
    chunkSize: 8,
  };
}

describe("streamSessionExport abort", () => {
  test("aborts mid-stream when the connection closes, logging nothing", async () => {
    const { db, runId, sent } = setup();
    let sends = 0;
    let closed = false;
    const deps = depsFor(db, sent, () => closed, () => {
      sends += 1;
      if (sends === 5) closed = true;
    });
    const n = await streamSessionExport(deps, runId, "markdown", "export-1", "x".repeat(200));
    expect(n).toBe(0);
    expect(sent.map((s) => s.method)).not.toContain("export.done");
    expect(readRun(db, runId).map((e) => e.kind)).not.toContain("session.exported");
  });

  test("observes a disconnect that lands while the last chunk is in flight", async () => {
    const { db, runId, sent } = setup();
    let closed = false;
    const deps = depsFor(db, sent, () => closed, () => {
      if (sent.length === 25) setTimeout(() => { closed = true; }, 0);
    });
    const n = await streamSessionExport(deps, runId, "markdown", "export-2", "y".repeat(200));
    expect(n).toBe(0);
    expect(sent.map((s) => s.method)).not.toContain("export.done");
    expect(readRun(db, runId).map((e) => e.kind)).not.toContain("session.exported");
  });

  test("streams fully and logs session.exported when the connection stays open", async () => {
    const { db, runId, sent } = setup();
    const deps = depsFor(db, sent, () => false);
    const n = await streamSessionExport(deps, runId, "markdown", "export-3", "z".repeat(200));
    expect(n).toBe(25);
    expect(sent.at(-1)?.method).toBe("export.done");
    expect(readRun(db, runId).map((e) => e.kind)).toContain("session.exported");
  });
});
