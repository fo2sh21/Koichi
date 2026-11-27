import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-amend-deny-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir, db: openLog(":memory:") };
}

const manifest = (): GraphManifestSpec => ({
  id: "amend-deny",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "file_write", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

const registry = createRegistry([writeFileTool, readFileTool]);

describe("denying an envelope amendment", () => {
  test("continues the run and hands the reason to the model", async () => {
    const { root, stateDir, db } = setup("continue");
    try {
      const args = { path: "a.txt", content: "no" };
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "w1", name: "write_file", args }] }),
        stubTurn({ text: "ok, I will not write it" }),
      ]);
      const common = { mode: "build" as const, projectRoot: root, stateDir, provider, registry };
      const paused = await runGraph(db, "amend-deny", manifest(), common);
      expect(paused.status).toBe("paused");
      expect(paused.pauseReason).toBe("awaiting-amendment");
      const res = await resumeGraph(db, "amend-deny", { ...common, denyAsk: true, denyReason: "use notes.md instead" });
      expect(res.status).toBe("succeeded");
      expect(existsSync(join(root, "a.txt"))).toBe(false);
      const kinds = readRun(db, "amend-deny").map((e) => e.kind);
      expect(kinds).toContain("tool.denied");
      expect(kinds).not.toContain("run.failed");
      expect(JSON.stringify(provider.requests.at(-1))).toContain("use notes.md instead");
    } finally {
      db.close();
    }
  });

  test("a human's deny note reaches the model as a user message, not tool output", async () => {
    const { root, stateDir, db } = setup("human");
    try {
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "w1", name: "write_file", args: { path: "a.txt", content: "no" } }] }),
        stubTurn({ text: "ok" }),
      ]);
      const common = { mode: "build" as const, projectRoot: root, stateDir, provider, registry };
      await runGraph(db, "amend-human", manifest(), common);
      const res = await resumeGraph(db, "amend-human", { ...common, denyAsk: true, denyReason: "write notes.md instead", denyHuman: true });
      expect(res.status).toBe("succeeded");
      const msgs = JSON.stringify(provider.requests.at(-1));
      expect(msgs).toContain("Their instructions follow");
      const req = provider.requests.at(-1)?.body as { messages?: { role: string; content: unknown }[] } | undefined;
      const user = (req?.messages ?? []).filter((m) => m.role === "user" && JSON.stringify(m.content).includes("write notes.md instead"));
      expect(user.length).toBe(1);
    } finally {
      db.close();
    }
  });

  test("a human deny with no note tells the model the user said no and not to retry", async () => {
    const { root, stateDir, db } = setup("plain");
    try {
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "w1", name: "write_file", args: { path: "a.txt", content: "no" } }] }),
        stubTurn({ text: "ok" }),
      ]);
      const common = { mode: "build" as const, projectRoot: root, stateDir, provider, registry };
      await runGraph(db, "amend-plain", manifest(), common);
      const res = await resumeGraph(db, "amend-plain", { ...common, denyAsk: true, denyHuman: true });
      expect(res.status).toBe("succeeded");
      const msgs = JSON.stringify(provider.requests.at(-1));
      expect(msgs).toContain("denied by the user. Do not retry this call");
      expect(msgs).not.toContain("denied earlier in this run with the same arguments");
    } finally {
      db.close();
    }
  });
});
