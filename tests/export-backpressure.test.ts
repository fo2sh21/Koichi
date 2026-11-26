import { describe, expect, test } from "bun:test";
import { openLog, startRun } from "../src/core/event-log.ts";
import { streamSessionExport } from "../src/daemon/sessions/export.ts";

describe("sessions.export backpressure", () => {
  test("waits while the sink is pressured, then finishes", async () => {
    const db = openLog(":memory:");
    startRun(db, "s-1");
    try {
      const sent: string[] = [];
      let polls = 0;
      const n = await streamSessionExport(
        {
          db,
          send: (_method, params) => {
            sent.push((params as { chunk: string }).chunk);
          },
          isClosed: () => false,
          bufferedBytes: () => (polls++ < 3 ? 10 * 1024 * 1024 : 0),
          chunkSize: 1000,
        },
        "s-1",
        "markdown",
        "e-1",
        "x".repeat(5000),
      );
      expect(polls).toBeGreaterThan(3);
      expect(n).toBe(5);
      expect(sent.join("")).toBe("x".repeat(5000));
    } finally {
      db.close();
    }
  });

  test("stops without the done marker when the sink closes mid-stream", async () => {
    const db = openLog(":memory:");
    startRun(db, "s-2");
    try {
      const sent: string[] = [];
      let closed = false;
      const timer = setTimeout(() => {
        closed = true;
      }, 50);
      try {
        const n = await streamSessionExport(
          {
            db,
            send: (_method, params) => {
              sent.push((params as { chunk: string }).chunk);
            },
            isClosed: () => closed,
            bufferedBytes: () => 10 * 1024 * 1024,
            chunkSize: 1000,
          },
          "s-2",
          "markdown",
          "e-2",
          "y".repeat(50000),
        );
        expect(n).toBe(0);
        expect(sent.length).toBeLessThan(50);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      db.close();
    }
  });
});
