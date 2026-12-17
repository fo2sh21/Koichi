import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-profile-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

type Profile = GraphManifestSpec["profile"];

function reasonManifest(
  declaredEffectClass: "read" | "file_write",
  profile?: Profile,
  planEnvelope?: GraphManifestSpec["planEnvelope"],
): GraphManifestSpec {
  return {
    id: `profile-${profile ?? "default"}-${declaredEffectClass}`,
    version: "1.0.0",
    tier: "plan",
    entryNodeId: "r",
    ...(profile ? { profile } : {}),
    ...(planEnvelope ? { planEnvelope } : {}),
    nodes: [
      { id: "r", kind: "reason", declaredEffectClass },
      { id: "s", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "r", to: "s" }],
  };
}

describe("profile tool set in the default envelope", () => {
  test("coding file_write runs see run_cmd and git_commit; the class cap is unchanged", () => {
    const { root } = scratch();
    const envelope = desugarManifest(reasonManifest("file_write", "coding"), { registry: defaultRegistry(), projectRoot: root }).planEnvelope;
    expect(envelope.allowedTools).toContain("run_cmd");
    expect(envelope.allowedTools).toContain("git_commit");
    expect(envelope.maxEffectClass).toBe("file_write");
  });

  test("coding read runs add neither tool", () => {
    const { root } = scratch();
    const envelope = desugarManifest(reasonManifest("read", "coding"), { registry: defaultRegistry(), projectRoot: root }).planEnvelope;
    expect(envelope.maxEffectClass).toBe("read");
    expect(envelope.allowedTools).not.toContain("run_cmd");
    expect(envelope.allowedTools).not.toContain("git_commit");
  });

  test("file-research adds neither tool", () => {
    const { root } = scratch();
    const envelope = desugarManifest(reasonManifest("file_write", "file-research"), { registry: defaultRegistry(), projectRoot: root }).planEnvelope;
    expect(envelope.allowedTools).not.toContain("run_cmd");
    expect(envelope.allowedTools).not.toContain("git_commit");
  });

  test("desktop and tester add run_cmd only", () => {
    const { root } = scratch();
    for (const profile of ["desktop", "tester"] as const) {
      const envelope = desugarManifest(reasonManifest("file_write", profile), { registry: defaultRegistry(), projectRoot: root }).planEnvelope;
      expect(envelope.allowedTools).toContain("run_cmd");
      expect(envelope.allowedTools).not.toContain("git_commit");
    }
  });

  test("an explicit planEnvelope is left untouched", () => {
    const { root } = scratch();
    const envelope = desugarManifest(
      reasonManifest("file_write", "coding", { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false }),
      { registry: defaultRegistry(), projectRoot: root },
    ).planEnvelope;
    expect(envelope.allowedTools).toEqual(["read_file"]);
  });

  test("a run_cmd call above the envelope class still asks instead of running silently", async () => {
    const { root, stateDir } = scratch();
    const desugared = desugarManifest(reasonManifest("file_write", "coding"), { registry: defaultRegistry(), projectRoot: root });
    expect(desugared.planEnvelope.allowedTools).toContain("run_cmd");
    expect(desugared.planEnvelope.maxEffectClass).toBe("file_write");

    const db = openLog(":memory:");
    try {
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: "run_cmd", args: { command: "git status" } }] }),
        stubTurn({ text: "done" }),
      ]);
      const out = await runGraph(db, "profile-gateway", reasonManifest("file_write", "coding"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry: defaultRegistry(),
        approvePlan: true,
        provider,
      });
      expect(out.status).toBe("paused");
      expect(out.pauseReason).toBe("awaiting-amendment");
      const pause = out.events.find((e) => e.kind === "run.paused");
      expect(pause ? JSON.parse(pause.payload).tool : null).toBe("run_cmd");
    } finally {
      db.close();
    }
  });
});
