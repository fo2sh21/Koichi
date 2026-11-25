import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-delta-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "f.txt"), "file-bytes");
  return { root, stateDir };
}

function loop(): GraphManifestSpec {
  return {
    id: "delta-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

const profile = { ...OPENCODE_GO, passBack: "none" as const };

describe("onDelta seam", () => {
  test("model stream events reach opts.onDelta in order", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider: Provider = {
      id: "delta",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
      async *send(): AsyncIterable<StreamEvent> {
        yield { type: "text", delta: "hel" };
        yield { type: "text", delta: "lo" };
        yield { type: "reasoning", field: "reasoning_content", delta: "thinking" };
        yield { type: "finish", reason: "stop" };
      },
    };
    const seen: StreamEvent[] = [];
    const out = await runGraph(db, "delta", loop(), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      profile,
      onDelta: (e) => {
        seen.push(e);
      },
    });
    expect(out.status).toBe("succeeded");
    expect(seen.map((e) => e.type)).toEqual(["text", "text", "reasoning", "finish"]);
    expect(seen.filter((e) => e.type === "text").map((e) => (e as { delta: string }).delta).join("")).toBe("hello");
    expect(verifyProjections(db, "delta").ok).toBe(true);
    db.close();
  });

  test("a run without onDelta assembles the same response", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider: Provider = {
      id: "delta-quiet",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
      async *send(): AsyncIterable<StreamEvent> {
        yield { type: "text", delta: "quiet" };
        yield { type: "finish", reason: "stop" };
      },
    };
    const out = await runGraph(db, "delta-quiet", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile });
    expect(out.status).toBe("succeeded");
    expect(verifyProjections(db, "delta-quiet").ok).toBe(true);
    db.close();
  });
});
