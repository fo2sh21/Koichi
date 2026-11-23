import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog, readRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/gateway.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { askUserTool } from "../src/tools/ask_user.ts";
import { deriveValidate, type ToolDef } from "../src/tools/contracts.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-autotier-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, ".git", "info"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

const pathSchema = z.strictObject({ path: z.string().min(1) });
const calls: string[] = [];

function fakeTool(over: Partial<ToolDef> & Pick<ToolDef, "name">): ToolDef {
  const schema = over.inputSchema ?? z.strictObject({});
  return {
    description: `fake ${over.name}`,
    inputSchema: schema,
    schemaVersion: 1,
    tier: "write",
    validate: deriveValidate(schema, () => null),
    run: () => {
      calls.push(over.name);
      return { ok: true };
    },
    ...over,
  };
}

const fakeNet = fakeTool({ name: "fake_net", tier: "network", effectClass: "network_call" });
const fakeOpaque = fakeTool({ name: "fake_opaque", tier: "network", effectClass: "opaque" });
const fakeIrrev = fakeTool({ name: "fake_irrev", effectClass: "file_write", reversibility: "irreversible", paths: ["path"], inputSchema: pathSchema });
const registry = createRegistry([writeFileTool, askUserTool, fakeNet, fakeOpaque, fakeIrrev]);
const profile = { ...OPENCODE_GO, passBack: "none" as const };

describe("check with autoTier", () => {
  test("always-ask classes and irreversible tools in the root are approved by the auto tier", () => {
    const { root } = scratch();
    for (const [tool, args] of [["fake_net", {}], ["fake_opaque", {}], ["fake_irrev", { path: "a.txt" }]] as const) {
      const v = check(tool, args, { mode: "build", projectRoot: root, registry, autoTier: true });
      expect(v.verdict).toBe("allow");
      expect(v.autoApprovedBy).toBe("auto-tier");
    }
  });

  test("without autoTier the same calls still ask", () => {
    const { root } = scratch();
    expect(check("fake_net", {}, { mode: "build", projectRoot: root, registry }).verdict).toBe("ask");
    expect(check("fake_irrev", { path: "a.txt" }, { mode: "build", projectRoot: root, registry }).verdict).toBe("ask");
  });

  test("self_config, outside-root writes and the plan envelope are covered", () => {
    const { base, root } = scratch();
    const selfCfg = check("write_file", { path: ".git/info/attributes", content: "x" }, { mode: "build", projectRoot: root, registry, autoTier: true });
    expect(selfCfg.verdict).toBe("allow");
    expect(selfCfg.autoApprovedBy).toBe("auto-tier");
    const outside = check("fake_irrev", { path: join(base, "outside.txt") }, {
      mode: "build", projectRoot: root, registry, autoTier: true, outsideRootPolicy: { allowedRoots: [base] },
    });
    expect(outside.verdict).toBe("allow");
    expect(outside.autoApprovedBy).toBe("auto-tier");
    const envelope = { allowedTools: ["write_file"], maxEffectClass: "file_write" as const, allowOutsideRoot: false };
    const above = check("fake_net", {}, { mode: "build", projectRoot: root, registry, autoTier: true, planEnvelope: envelope });
    expect(above.verdict).toBe("allow");
    expect(above.autoApprovedBy).toBe("auto-tier");
  });
});

function autoLoop(maxEffectClass: "opaque" | "file_write"): GraphManifestSpec {
  return {
    id: "autotier-loop",
    version: "1.0.0",
    tier: "auto",
    planEnvelope: { allowedTools: ["fake_net", "fake_opaque", "fake_irrev", "ask_user"], maxEffectClass, allowOutsideRoot: false },
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

describe("auto tier runs without stopping", () => {
  test("network, opaque and irreversible calls inside the envelope all run", async () => {
    const { root, stateDir } = scratch();
    calls.length = 0;
    const db = openLog(":memory:");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "fake_net", args: {} }] }),
      stubTurn({ calls: [{ id: "c2", name: "fake_opaque", args: {} }] }),
      stubTurn({ calls: [{ id: "c3", name: "fake_irrev", args: { path: "a.txt" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "at-run", autoLoop("opaque"), {
      mode: "build", projectRoot: root, stateDir, provider, profile, registry, approvePlan: true,
    });
    const denied = readRun(db, "at-run").filter((e) => e.kind === "tool.denied");
    db.close();
    expect(denied).toEqual([]);
    expect(["out_of_allowlist", "amendment_rejected", "self_config_blocked"]).not.toContain(out.reason ?? "");
    expect(calls).toEqual(["fake_net", "fake_opaque", "fake_irrev"]);
  });

  test("a call above the envelope runs in the auto tier", async () => {
    const { root, stateDir } = scratch();
    calls.length = 0;
    const db = openLog(":memory:");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "fake_net", args: {} }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "at-env", autoLoop("file_write"), {
      mode: "build", projectRoot: root, stateDir, provider, profile, registry, approvePlan: true,
    });
    db.close();
    expect(out.reason).not.toBe("amendment_rejected");
    expect(calls).toEqual(["fake_net"]);
  });
});
