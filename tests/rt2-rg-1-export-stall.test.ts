import { describe, expect, test } from "bun:test";
import { openLog, startRun } from "../src/core/event-log.ts";
import { streamSessionExport } from "../src/daemon/sessions/export.ts";

describe("rg-1: sessions.export backpressure wait has no deadline (stalled export holds ~2x payload forever)", () => {
  test("stream under sustained backpressure still finishes promptly", async () => {
    const db = openLog(":memory:");
    try {
      const sent: string[] = [];
      let done = false;
      const pending = streamSessionExport(
        {
          db,
          send: (method, params) => {
            sent.push(method);
            void params;
          },
          isClosed: () => false,
          bufferedBytes: () => 10 * 1024 * 1024,
          chunkSize: 8,
          stallTimeoutMs: 50,
        },
        "s-1",
        "markdown",
        "e-1",
        "x".repeat(1024),
      ).then(
        (n) => {
          done = true;
          return n;
        },
      );
      await Bun.sleep(300);
      expect(done).toBe(true);
      expect(await pending).toBe(0);
      expect(sent).not.toContain("export.done");
    } finally {
      db.close();
    }
  });

  test("control: healthy sink completes", async () => {
    const db = openLog(":memory:");
    startRun(db, "s-1");
    try {
      const methods: string[] = [];
      const n = await streamSessionExport(
        {
          db,
          send: (method) => {
            methods.push(method);
          },
          isClosed: () => false,
          bufferedBytes: () => 0,
          chunkSize: 1024,
        },
        "s-1",
        "markdown",
        "e-1",
        "x".repeat(3000),
      );
      expect(n).toBe(3);
      expect(methods[methods.length - 1]).toBe("export.done");
    } finally {
      db.close();
    }
  });
});
