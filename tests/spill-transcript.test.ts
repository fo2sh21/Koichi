import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDbBlob } from "../src/core/db-blobs.ts";
import { openLog } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { SPILL_THRESHOLD } from "../src/context/spill.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-spill-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  writeFileSync(join(root, "b.txt"), "beta");
  return { db: openLog(":memory:"), opts: { mode: "build" as const, projectRoot: root, stateDir } };
}

const loop = (prompt?: string): GraphManifestSpec => ({
  id: "provider-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true }, ...(prompt ? { prompt } : {}) },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

const numbered = (n: number, width = 40) => Array.from({ length: n }, (_, i) => `line ${i + 1} ${"x".repeat(width)}`).join("\n");

describe("tool outputs in the transcript", () => {
  test("an output over the threshold is spilled: the transcript keeps the elided form, the blob keeps the full text", async () => {
    const { db, opts } = setup("big");
    const big = numbered(400);
    expect(big.length).toBeGreaterThan(SPILL_THRESHOLD);
    writeFileSync(join(opts.projectRoot, "big.txt"), big);
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "read_file", args: { path: "big.txt" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "spill", loop(), { ...opts, provider });
    expect(out.status).toBe("succeeded");
    const items = projectedTranscript(db, "spill").map((r) => loadTranscriptItem(db, r.blob_ref));
    const found = items.find((i) => i.kind === "tool_result" && i.toolCallId === "c1");
    if (!found || found.kind !== "tool_result") throw new Error("missing tool_result c1");
    expect(found.content.length).toBeLessThan(SPILL_THRESHOLD);
    const parsed = JSON.parse(found.content) as { content: string; bytes_read: unknown };
    expect(parsed.content.startsWith("[output spilled: ")).toBe(true);
    expect(parsed.content).toContain("line 400 ");
    expect(typeof parsed.bytes_read).toBe("number");
    expect(parsed.content).toContain("output was truncated");
    const ref = (db.query("SELECT hash FROM blob_store").all() as { hash: string }[]).map((r) => r.hash).find((h) => readDbBlob(db, h).toString("utf8").includes("line 200 "));
    if (!ref) throw new Error("missing spilled blob");
    const full = readDbBlob(db, ref).toString("utf8");
    expect(full).toContain("line 1 ");
    expect(full).toContain("line 200 ");
    expect(full).toContain("line 400 ");
    const messages = (provider.requests[1]!.body.messages as { role: string; content: unknown }[]);
    expect(messages.some((m) => m.role === "tool" && m.content === found.content)).toBe(true);
  });

  test("an output at or under the threshold is unchanged", async () => {
    const { db, opts } = setup("small");
    const small = numbered(50);
    expect(small.length).toBeLessThanOrEqual(SPILL_THRESHOLD);
    writeFileSync(join(opts.projectRoot, "small.txt"), small);
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "read_file", args: { path: "small.txt" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "spill", loop(), { ...opts, provider });
    expect(out.status).toBe("succeeded");
    const items = projectedTranscript(db, "spill").map((r) => loadTranscriptItem(db, r.blob_ref));
    const found = items.find((i) => i.kind === "tool_result" && i.toolCallId === "c1");
    if (!found || found.kind !== "tool_result") throw new Error("missing tool_result c1");
    expect(found.content).not.toContain("[output spilled: ");
    expect(found.content).toContain("line 50 ");
  });
});
