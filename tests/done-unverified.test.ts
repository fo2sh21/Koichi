import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog, readRun } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph, type GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { deriveValidate } from "../src/tools/contracts.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-doneunv-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

const persistSchema = z.strictObject({});
const fakePersist: ToolDef = {
  name: "fake_persist",
  description: "fake_persist",
  inputSchema: persistSchema,
  schemaVersion: 1,
  tier: "write",
  effectClass: "persistent_effect",
  validate: deriveValidate(persistSchema, () => null),
  run: () => "ok",
};

const registry = createRegistry([writeFileTool, fakePersist]);
const profile = { ...OPENCODE_GO, passBack: "none" as const };

function loop(tier: "auto" | "plan", tools: string[]): GraphManifestSpec {
  return {
    id: "du-loop",
    version: "1.0.0",
    tier,
    planEnvelope: { allowedTools: tools, maxEffectClass: "persistent_effect", allowOutsideRoot: false },
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

describe("auto runs with unchecked effects end done_unverified", () => {
  test("an unchecked file write ends done_unverified and the file is written", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "write_file", args: { path: "a.txt", content: "hi" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "du-write", loop("auto", ["write_file"]), {
      mode: "build", projectRoot: root, stateDir, provider, profile, registry, approvePlan: true,
    });
    const terminal = readRun(db, "du-write").filter((e) => e.kind === "run.done_unverified");
    db.close();
    expect(out.status).toBe("done_unverified");
    expect(out.terminal).toBe(true);
    expect(out.reason).toBe("unverified_effect");
    expect(out.unverifiedEventIds!.length).toBeGreaterThan(0);
    expect(terminal).toHaveLength(1);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("hi");
  });

  test("an unchecked non-file effect ends done_unverified", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "fake_persist", args: {} }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "du-persist", loop("auto", ["fake_persist"]), {
      mode: "build", projectRoot: root, stateDir, provider, profile, registry, approvePlan: true,
    });
    db.close();
    expect(out.status).toBe("done_unverified");
    expect(out.unverifiedEventIds!.length).toBeGreaterThan(0);
  });

  test("a verified auto write still succeeds", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const manifest = {
      ...buildDirectGraph({ id: "du-verified", tool: "write_file", args: { path: "v.txt", content: "ok" } }),
      tier: "auto" as const,
    };
    const out = await runGraph(db, "du-verified", manifest, { mode: "build", projectRoot: root, stateDir, registry, approvePlan: true });
    db.close();
    expect(out.status).toBe("succeeded");
  });

  test("a done_unverified run cannot be resumed", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "write_file", args: { path: "r.txt", content: "x" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "du-resume", loop("auto", ["write_file"]), {
      mode: "build", projectRoot: root, stateDir, provider, profile, registry, approvePlan: true,
    });
    expect(out.status).toBe("done_unverified");
    await expect(resumeGraph(db, "du-resume", { mode: "build", projectRoot: root, stateDir, registry })).rejects.toThrow("status is 'done_unverified'");
    const status = (db.query("SELECT status FROM runs WHERE id = ?").get("du-resume") as { status: string }).status;
    db.close();
    expect(status).toBe("done_unverified");
  });
});
