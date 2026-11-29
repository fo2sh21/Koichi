import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { QuotaGate } from "../src/providers/quota-types.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function manifest(tier: "direct" | "auto"): GraphManifestSpec {
  return {
    id: "watchdog-pre-turn",
    version: "1.0.0",
    tier,
    entryNodeId: "r-1",
    nodes: [
      { id: "r-1", kind: "reason", prompt: "Step 1" },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "r-1", to: "stop-1" }],
  };
}

const slowGate: QuotaGate = {
  stopAtPercent: 90,
  minBalance: 0,
  everyTurns: 1,
  sources: [
    {
      provider: "opencode-go",
      async read() {
        await new Promise((r) => setTimeout(r, 120));
        return {
          source: "opencode-go",
          fetchedAtMs: 1,
          windows: [{ id: "rolling", percent: 10, resetsAt: null, limited: false, confidence: "reported" }],
        };
      },
    },
  ],
};

describe("watchdog expiring before the model turn", () => {
  for (const [tier, status, field] of [
    ["direct", "paused", "pauseReason"],
    ["auto", "failed", "reason"],
  ] as const) {
    test(`${tier} tier reports no_progress, not execution_error`, async () => {
      const base = mkdtempSync(join(tmpdir(), "lma-wd-pre-"));
      dirs.push(base);
      const root = join(base, "proj");
      const stateDir = join(base, "state");
      mkdirSync(root, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      const db = openLog(":memory:");
      try {
        const out = await runGraph(db, `wd-${tier}`, manifest(tier), {
          mode: "build",
          projectRoot: root,
          stateDir,
          inactivityWatchdogMs: 25,
          quota: slowGate,
          provider: createStubProvider(() => stubTurn({ text: "done" })),
        });
        expect(out.status).toBe(status);
        expect((out as unknown as Record<string, unknown>)[field]).toBe("no_progress");
      } finally {
        db.close();
      }
    });
  }
});
