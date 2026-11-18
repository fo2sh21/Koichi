import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const DEFAULT_MAX_CONSECUTIVE_FAILURES = 5;

const loopManifest: GraphManifestSpec = {
  id: "consecutive-failures-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
  nodes: [
    {
      id: "loop-1",
      kind: "loop",
      declaredEffectClass: "read",
      terminationCondition: { op: "eq", path: "done", value: true },
    },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

describe("consecutive failure counter across text-only continue turns", () => {
  test("truncated text-only turns produce stopReason continue without counting as failures", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lma-cf-neutral-"));
    const ws = join(tmp, "ws");
    const stateDir = join(tmp, "state");
    mkdirSync(ws, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const db = openLog(":memory:");
    try {
      let turn = 0;
      const provider = createStubProvider(() => {
        turn++;
        if (turn <= DEFAULT_MAX_CONSECUTIVE_FAILURES + 1) {
          return stubTurn({ text: `partial-${turn}`, finish: "length" });
        }
        return stubTurn({ text: "done" });
      });

      const out = await runGraph(db, "neutral-turns", loopManifest, {
        mode: "build",
        projectRoot: ws,
        stateDir,
        provider,
      });

      expect(out.status).toBe("succeeded");
      const turns = readRun(db, "neutral-turns")
        .filter((e) => e.kind === "model.turn")
        .map((e) => JSON.parse(e.payload) as { proposalCount: number; stopReason: string });
      expect(turns.slice(0, DEFAULT_MAX_CONSECUTIVE_FAILURES + 1).every((t) => t.proposalCount === 0 && t.stopReason === "continue")).toBe(true);
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("alternating failing tool calls with neutral text-only continue turns trips repeated_failures at the same failure count as back-to-back failures", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lma-cf-alt-"));
    const ws = join(tmp, "ws");
    const stateDir = join(tmp, "state");
    mkdirSync(ws, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const db = openLog(":memory:");
    try {
      const backToBackProvider = createStubProvider((_req, turn) =>
        stubTurn({ calls: [{ name: "read_file", args: { path: `missing-${turn}.txt` } }] }),
      );
      const backToBack = await runGraph(db, "back-to-back", loopManifest, {
        mode: "build",
        projectRoot: ws,
        stateDir,
        provider: backToBackProvider,
      });
      expect(backToBack.status).toBe("paused");
      expect(backToBack.pauseReason).toBe("repeated_failures");
      const backToBackDenied = readRun(db, "back-to-back").filter((e) => e.kind === "tool.denied").length;
      expect(backToBackDenied).toBe(DEFAULT_MAX_CONSECUTIVE_FAILURES);
      expect(backToBackProvider.requests.length).toBe(DEFAULT_MAX_CONSECUTIVE_FAILURES);

      const alternatingProvider = createStubProvider((_req, turn) =>
        turn % 2 === 0
          ? stubTurn({ calls: [{ name: "read_file", args: { path: `missing-${turn}.txt` } }] })
          : stubTurn({ text: `truncated-${turn}`, finish: "length" }),
      );
      const alternating = await runGraph(db, "alternating", loopManifest, {
        mode: "build",
        projectRoot: ws,
        stateDir,
        provider: alternatingProvider,
      });
      expect(alternating.status).toBe("paused");
      expect(alternating.pauseReason).toBe("repeated_failures");
      const alternatingDenied = readRun(db, "alternating").filter((e) => e.kind === "tool.denied").length;
      expect(alternatingDenied).toBe(backToBackDenied);
      expect(alternatingProvider.requests.length).toBe(DEFAULT_MAX_CONSECUTIVE_FAILURES * 2 - 1);
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
