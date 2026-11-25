import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { ModelDelta } from "../src/graph/engine/types.ts";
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

function runOpts(root: string, stateDir: string, provider: Provider, onDelta?: (d: ModelDelta) => void) {
  return {
    mode: "build" as const,
    projectRoot: root,
    stateDir,
    provider,
    profile: { ...OPENCODE_GO, passBack: "none" as const },
    ...(onDelta ? { onDelta } : {}),
  };
}

function scripted(events: StreamEvent[]): Provider {
  return {
    id: "delta",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    async *send(): AsyncIterable<StreamEvent> {
      yield* events;
    },
  };
}

describe("onDelta seam", () => {
  test("model stream events reach onDelta as nodeId/stream/chunk in order", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const big = `prefix-${"x".repeat(400)}-suffix`;
    const seen: ModelDelta[] = [];
    const out = await runGraph(
      db,
      "delta",
      loop(),
      runOpts(root, stateDir, scripted([{ type: "text", delta: big }, { type: "finish", reason: "stop" }]), (d) => {
        seen.push(d);
      }),
    );
    expect(out.status).toBe("succeeded");
    expect(seen.length).toBeGreaterThan(1);
    expect(new Set(seen.map((d) => d.stream))).toEqual(new Set(["text"]));
    for (const d of seen) expect(d.nodeId).toBe("loop-1");
    expect(seen.map((d) => d.chunk).join("")).toBe(big);
    expect(verifyProjections(db, "delta").ok).toBe(true);
    db.close();
  });

  test("reasoning chunks arrive on their own stream", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const seen: ModelDelta[] = [];
    const out = await runGraph(
      db,
      "delta-reason",
      loop(),
      runOpts(
        root,
        stateDir,
        scripted([
          { type: "reasoning", field: "reasoning_content", delta: `musing-${"y".repeat(300)}-end` },
          { type: "finish", reason: "stop" },
        ]),
        (d) => {
          seen.push(d);
        },
      ),
    );
    expect(out.status).toBe("succeeded");
    expect(seen.map((d) => d.stream)).toEqual(seen.map(() => "reasoning"));
    expect(seen.map((d) => d.chunk).join("")).toBe(`musing-${"y".repeat(300)}-end`);
    db.close();
  });

  test("chunks pass the streaming scrubber before delivery", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const home = homedir();
    const seen: ModelDelta[] = [];
    const out = await runGraph(
      db,
      "delta-scrub",
      loop(),
      runOpts(root, stateDir, scripted([{ type: "text", delta: `path is ${home}/proj/file.txt end` }, { type: "finish", reason: "stop" }]), (d) => {
        seen.push(d);
      }),
    );
    expect(out.status).toBe("succeeded");
    const joined = seen.map((d) => d.chunk).join("");
    expect(joined).not.toContain(home);
    expect(joined).toContain("~/proj/file.txt");
    db.close();
  });

  test("a throwing onDelta does not break the run", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    let calls = 0;
    const out = await runGraph(
      db,
      "delta-throw",
      loop(),
      runOpts(root, stateDir, scripted([{ type: "text", delta: "boom-town", }, { type: "finish", reason: "stop" }]), () => {
        calls++;
        throw new Error("subscriber blew up");
      }),
    );
    expect(out.status).toBe("succeeded");
    expect(calls).toBeGreaterThan(0);
    expect(verifyProjections(db, "delta-throw").ok).toBe(true);
    db.close();
  });

  test("a run without onDelta assembles the same response", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const out = await runGraph(
      db,
      "delta-quiet",
      loop(),
      runOpts(root, stateDir, scripted([{ type: "text", delta: "quiet" }, { type: "finish", reason: "stop" }])),
    );
    expect(out.status).toBe("succeeded");
    expect(verifyProjections(db, "delta-quiet").ok).toBe(true);
    db.close();
  });
});
