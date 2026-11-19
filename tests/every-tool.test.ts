import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { compilePrefix } from "../src/context/compiler.ts";
import { openLog } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { deriveValidate, type ToolDef } from "../src/tools/contracts.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-every-tool-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function makeTool(over: Partial<ToolDef> & Pick<ToolDef, "name" | "inputSchema">): ToolDef {
  return {
    description: `test tool ${over.name}`,
    schemaVersion: 1,
    tier: "write",
    validate: deriveValidate(over.inputSchema, () => null),
    run: () => ({ ok: true }),
    ...over,
  };
}

const gitCommitTool = makeTool({
  name: "git_commit_stub",
  tier: "write",
  effectClass: "git_commit",
  inputSchema: z.strictObject({ message: z.string().min(1) }),
  run: (args) => ({ committed: (args as { message: string }).message }),
});

const networkTool = makeTool({
  name: "net_stub",
  tier: "network",
  effectClass: "network_call",
  inputSchema: z.strictObject({ url: z.string().min(1) }),
  run: (args) => ({ fetched: (args as { url: string }).url }),
});

const registry = createRegistry([...defaultRegistry().tools.values(), gitCommitTool, networkTool]);
const allToolNames = [...registry.tools.keys()].sort();

function reasonManifest(
  declaredEffectClass: GraphManifestSpec["nodes"][number]["declaredEffectClass"],
  planEnvelope?: GraphManifestSpec["planEnvelope"],
  verifyPath?: string,
): GraphManifestSpec {
  const nodes: GraphManifestSpec["nodes"] = [
    { id: "r-1", kind: "reason", declaredEffectClass },
    ...(verifyPath ? [{ id: "v-1", kind: "verify" as const, verifier: { verifierKind: "file_hash" as const, path: verifyPath } }] : []),
    { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
  ];
  const edges: GraphManifestSpec["edges"] = verifyPath
    ? [
        { from: "r-1", to: "v-1" },
        { from: "v-1", to: "s-1", when: "pass" },
      ]
    : [{ from: "r-1", to: "s-1" }];
  return {
    id: `every-tool-${declaredEffectClass}`,
    version: "1.0.0",
    tier: "plan",
    entryNodeId: "r-1",
    ...(planEnvelope ? { planEnvelope } : {}),
    nodes,
    edges,
  };
}

function pausedPayload(events: readonly { kind: string; payload: string }[]): Record<string, unknown> {
  const ev = events.find((e) => e.kind === "run.paused");
  return ev ? (JSON.parse(ev.payload) as Record<string, unknown>) : {};
}

describe("every tool offered on the wire; envelope and always-ask enforced at gateway", () => {
  test("compiled prefix lists every registry tool even when the plan envelope is narrower", async () => {
    const prefix = JSON.parse(
      compilePrefix(registry, {
        contract: {
          tier: "plan",
          allowedTools: ["read_file"],
          maxEffectClass: "read",
          allowOutsideRoot: false,
          maxToolsPerTurn: 8,
        },
      }),
    ) as { system: string; tools: { function: { name: string } }[] };

    expect(prefix.tools.map((t) => t.function.name)).toEqual(allToolNames);
    expect(prefix.system).toContain("Allowed tools: read_file");

    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const provider = createStubProvider([stubTurn({ text: "done" })]);
      const manifest = reasonManifest("file_write", {
        allowedTools: ["read_file", "write_file"],
        maxEffectClass: "file_write",
        allowOutsideRoot: false,
      });
      const out = await runGraph(db, "wire-tools", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry,
        approvePlan: true,
        provider,
      });
      expect(out.status).toBe("succeeded");
      expect(provider.requests).toHaveLength(1);
      const wireTools = (provider.requests[0]!.body.tools as { function: { name: string } }[]).map(
        (t) => t.function.name,
      );
      expect(wireTools).toEqual(allToolNames);
    } finally {
      db.close();
    }
  });

  test("in a file_write model graph, non-autoGrant git_commit tool asks (amendment) while write_file runs normally", async () => {
    const { root, stateDir } = scratch();
    const manifest = reasonManifest("file_write");
    const desugared = desugarManifest(manifest, { projectRoot: root, registry });
    expect(desugared.planEnvelope.maxEffectClass).toBe("file_write");
    expect(desugared.planEnvelope.allowedTools).toContain("write_file");
    expect(desugared.planEnvelope.allowedTools).not.toContain("git_commit_stub");

    const db = openLog(":memory:");
    try {
      const writeProvider = createStubProvider([
        stubTurn({ calls: [{ name: "write_file", args: { path: "note.txt", content: "hello" } }] }),
        stubTurn({ text: "wrote file" }),
      ]);
      const writeOut = await runGraph(db, "inside-env", reasonManifest("file_write", undefined, "note.txt"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry,
        approvePlan: true,
        provider: writeProvider,
      });
      expect(writeOut.status).toBe("succeeded");
      expect(readFileSync(join(root, "note.txt"), "utf8")).toBe("hello");
      expect(writeOut.events.some((e) => e.kind === "run.paused")).toBe(false);

      const commitProvider = createStubProvider([
        stubTurn({ calls: [{ name: "git_commit_stub", args: { message: "feat: test" } }] }),
        stubTurn({ text: "committed" }),
      ]);
      const commitOut = await runGraph(db, "outside-env-git-commit", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry,
        approvePlan: true,
        provider: commitProvider,
      });
      expect(commitOut.status).toBe("paused");
      expect(commitOut.pauseReason).toBe("awaiting-amendment");
      const pause = pausedPayload(commitOut.events);
      expect(pause.tool).toBe("git_commit_stub");
      expect(pause.askScope).toBe("amendment");

      const resumed = await resumeGraph(db, "outside-env-git-commit", {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry,
        approveAmendment: true,
        humanApprovalId: "appr-commit",
        provider: commitProvider,
      });
      expect(resumed.status).toBe("succeeded");
      expect(
        resumed.events.some((e) => e.kind === "tool.result" && e.payload.includes('"committed":"feat: test"')),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  test("an always-ask effect class asks even when its tool is inside the envelope", async () => {
    const { root, stateDir } = scratch();
    const manifest = reasonManifest("network_call", {
      allowedTools: ["read_file", "net_stub"],
      maxEffectClass: "network_call",
      allowOutsideRoot: false,
    });
    const desugared = desugarManifest(manifest, { projectRoot: root, registry });
    expect(desugared.planEnvelope.allowedTools).toContain("net_stub");

    const db = openLog(":memory:");
    try {
      const provider = createStubProvider([
        stubTurn({ calls: [{ name: "net_stub", args: { url: "https://example.invalid" } }] }),
        stubTurn({ text: "fetched" }),
      ]);
      const out = await runGraph(db, "always-ask-in-env", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry,
        approvePlan: true,
        alwaysAllow: true,
        provider,
      });
      expect(out.status).toBe("paused");
      expect(out.pauseReason).toBe("awaiting-ask");
      const pause = pausedPayload(out.events);
      expect(pause.tool).toBe("net_stub");
      expect(pause.askScope).toBe("always_ask_class");

      const resumed = await resumeGraph(db, "always-ask-in-env", {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry,
        humanApprovalId: "appr-net",
        provider,
      });
      expect(resumed.status).toBe("succeeded");
      expect(
        resumed.events.some((e) => e.kind === "tool.result" && e.payload.includes('"fetched":"https://example.invalid"')),
      ).toBe(true);
    } finally {
      db.close();
    }
  });
});
