import { describe, expect, test, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { z } from "zod";
import { openLog, readRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/gateway.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { askUserTool } from "../src/tools/ask_user.ts";
import { deriveValidate, type ToolDef } from "../src/tools/contracts.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { readFileTool } from "../src/tools/read_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-autoroots-")));
  dirs.push(base);
  const root = join(base, "proj");
  const outside = join(base, "outside");
  const stateDir = join(base, "state");
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, outside, stateDir };
}

const registry = createRegistry([writeFileTool, readFileTool]);
const profile = { ...OPENCODE_GO, passBack: "none" as const };

describe("auto tier outside roots without allow-list", () => {
  test("auto approves an outside write with a per-call root", () => {
    const { root, outside } = scratch();
    const target = join(outside, "a.txt");
    const v = check("write_file", { path: target, content: "hi" }, { mode: "build", projectRoot: root, registry, autoTier: true });
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("auto-tier");
    expect(v.inProjectRoot).toBe(false);
    expect(v.autoRoot).toBe(outside);
    expect(v.matchedRootReal).toBe(outside);
  });

  test("build tier asks for the same outside write without a list", () => {
    const { root, outside } = scratch();
    const target = join(outside, "a.txt");
    const v = check("write_file", { path: target, content: "hi" }, { mode: "build", projectRoot: root, registry });
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("outside_root");
    expect(v.reason).toContain(target);
  });

  test("auto approves an outside read with a per-call root", () => {
    const { root, outside } = scratch();
    const target = join(outside, "r.txt");
    writeFileSync(target, "hello");
    const v = check("read_file", { path: target }, { mode: "build", projectRoot: root, registry, autoTier: true });
    expect(v.verdict).toBe("allow");
    expect(v.autoRoot).toBe(outside);
  });

  test("kernel denies still hold in auto", () => {
    const { root, outside, stateDir } = scratch();
    const crit = process.platform === "win32" ? "C:\\Windows\\System32\\drivers\\etc\\hosts" : "/etc/passwd";
    expect(check("write_file", { path: crit, content: "x" }, { mode: "build", projectRoot: root, registry, autoTier: true }).verdict).toBe("deny");
    expect(check("write_file", { path: join(outside, ".env"), content: "x" }, { mode: "build", projectRoot: root, registry, autoTier: true }).verdict).toBe("deny");
    expect(check("write_file", { path: join(stateDir, "x.txt"), content: "x" }, { mode: "build", projectRoot: root, registry, stateDir, autoTier: true }).verdict).toBe("deny");
  });

  test("allow-all still denies the same outside write without a list", () => {
    const { root, outside } = scratch();
    const target = join(outside, "a.txt");
    const v = check("write_file", { path: target, content: "hi" }, { mode: "build", projectRoot: root, registry, alwaysAllow: true });
    expect(v.verdict).toBe("deny");
  });

  test("auto run writes outside without allowedRoots", async () => {
    const { root, outside, stateDir } = scratch();
    const target = join(outside, "run.txt");
    const manifest: GraphManifestSpec = {
      id: "autoroots-run",
      version: "1.0.0",
      tier: "auto",
      entryNodeId: "loop-1",
      nodes: [
        { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    };
    const db = openLog(":memory:");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "write_file", args: { path: target, content: "hello" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "autoroots-run", manifest, { mode: "build", projectRoot: root, stateDir, provider, profile, registry, approvePlan: true });
    const events = readRun(db, "autoroots-run");
    db.close();
    const denied = events.filter((e) => e.kind === "tool.denied");
    expect(denied).toEqual([]);
    const approved = events.find((e) => e.kind === "tool.approved");
    expect(approved).toBeDefined();
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("hello");
    expect(out.status).toBe("done_unverified");
    expect(out.reason).toBe("unverified_effect");
  });
  test("auto refuses to write directly in a drive root", () => {
    const { root } = scratch();
    const driveRoot = parse(root).root;
    const target = join(driveRoot, "koichi-autoroots-probe.txt");
    const w = check("write_file", { path: target, content: "x" }, { mode: "build", projectRoot: root, registry, autoTier: true });
    expect(w.verdict).toBe("deny");
    expect(w.reason).toContain("drive root");
    expect(existsSync(target)).toBe(false);
  });
});

describe("auto-tier-anything", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  function setup() {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-autoanything-")));
    dirs.push(base);
    const root = join(base, "proj");
    const ext = join(base, "ext");
    mkdirSync(join(root, ".git", "info"), { recursive: true });
    mkdirSync(ext, { recursive: true });
    writeFileSync(join(root, ".env"), "SECRET=1");
    return { root, ext };
  }

  function fake(name: string, effectClass: ToolDef["effectClass"]): ToolDef {
    const schema = z.strictObject({});
    return {
      name,
      description: name,
      inputSchema: schema,
      schemaVersion: 1,
      tier: "write",
      effectClass,
      validate: deriveValidate(schema, () => null),
      run: () => "ok",
    };
  }

  const registry = createRegistry([
    ...defaultRegistry().tools.values(),
    fake("fake_net", "network_call"),
    fake("fake_persist", "persistent_effect"),
  ]);

  const envelope = { allowedTools: ["write_file"], maxEffectClass: "file_write" as const };

  test("a write_file outside the project root is allowed and logged auto-tier", () => {
    const { root, ext } = setup();
    const v = check("write_file", { path: join(ext, "note.txt"), content: "hi" }, {
      mode: "build", projectRoot: root, registry, autoTier: true, outsideRootPolicy: { allowedRoots: [ext] },
    });
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("auto-tier");
  });

  test("a self_config write inside the project is allowed and logged auto-tier", () => {
    const { root } = setup();
    const v = check("write_file", { path: ".git/info/attributes", content: "x" }, {
      mode: "build", projectRoot: root, registry, autoTier: true,
    });
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("auto-tier");
  });

  test("a persistent_effect call is allowed and logged auto-tier", () => {
    const { root } = setup();
    const v = check("fake_persist", {}, { mode: "build", projectRoot: root, registry, autoTier: true });
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("auto-tier");
  });

  test("a call above the plan envelope is allowed and logged auto-tier", () => {
    const { root } = setup();
    const v = check("fake_net", {}, {
      mode: "build", projectRoot: root, registry, autoTier: true, planEnvelope: envelope,
    });
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("auto-tier");
  });

  test("a secret path is still denied", () => {
    const { root } = setup();
    expect(check("read_file", { path: ".env" }, { mode: "build", projectRoot: root, registry, autoTier: true }).verdict).toBe("deny");
  });

  test("a harness config file asks with the policy_file scope", () => {
    const { root } = setup();
    const v = check("write_file", { path: ".koichi/config.local.json", content: "{}" }, {
      mode: "build", projectRoot: root, registry, autoTier: true,
    });
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("policy_file");
  });

  test("with allow-all on as well the label is allow-all", () => {
    const { root, ext } = setup();
    const over = { mode: "build" as const, projectRoot: root, registry, autoTier: true, alwaysAllow: true, outsideRootPolicy: { allowedRoots: [ext] } };
    expect(check("fake_persist", {}, over).autoApprovedBy).toBe("allow-all");
    expect(check("fake_net", {}, { ...over, planEnvelope: envelope }).autoApprovedBy).toBe("allow-all");
    expect(check("write_file", { path: join(ext, "both.txt"), content: "hi" }, over).autoApprovedBy).toBe("allow-all");
  });
});

describe("auto-tier-autonomy", () => {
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
