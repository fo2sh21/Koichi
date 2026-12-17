import { afterAll, describe, test, expect } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { canonicalJson } from "../src/core/jcs.ts";
import { openLog } from "../src/core/event-log.ts";
import { check } from "../src/gateway/gateway.ts";
import { captureRegistrySnapshot, desugarManifest, verifyRegistrySnapshotParity } from "../src/graph/desugar.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph, type GraphManifestSpec } from "../src/graph/nodes.ts";
import { deriveValidate, type ToolDef } from "../src/tools/contracts.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry, defaultRegistry, toolFingerprint, wireSchemaJcs } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { WIRE_SCHEMA_GOLDEN, DEFAULT_REGISTRY_VERSION, TOOL_FINGERPRINT_GOLDEN } from "./golden/registry-golden.ts";
import { FIXTURES, resumeFixture, type NormEvent } from "./golden/scenarios.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "lma-reg-")));
  dirs.push(d);
  return d;
}

function fakeTool(over: Partial<ToolDef> & Pick<ToolDef, "name">): ToolDef {
  const schema = z.strictObject({});
  return {
    description: `fake ${over.name}`,
    inputSchema: schema,
    schemaVersion: 1,
    tier: "write",
    validate: deriveValidate(schema, () => null),
    run: () => ({}),
    ...over,
  };
}

describe("wire schema (JCS) golden bytes", () => {
  test("read_file and write_file wire schemas are byte-identical to the golden", () => {
    expect(wireSchemaJcs(readFileTool)).toBe(WIRE_SCHEMA_GOLDEN.read_file);
    expect(wireSchemaJcs(writeFileTool)).toBe(WIRE_SCHEMA_GOLDEN.write_file);
  });

  test("default registry version is pinned", () => {
    expect(defaultRegistry().version).toBe(DEFAULT_REGISTRY_VERSION);
    expect(defaultRegistry()).toBe(defaultRegistry());
  });

  test("canonicalJson sorts keys recursively and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: [{ d: true, c: null }], u: undefined })).toBe('{"a":[{"c":null,"d":true}],"b":1}');
  });
});

describe("createRegistry", () => {
  test("rejects duplicates, bad descriptions and bad schemaVersion", () => {
    expect(() => createRegistry([readFileTool, readFileTool])).toThrow(/duplicate/);
    expect(() => createRegistry([fakeTool({ name: "x", description: "y".repeat(201) })])).toThrow(/description/);
    expect(() => createRegistry([fakeTool({ name: "x", schemaVersion: 0 })])).toThrow(/schemaVersion/);
  });

  test("version tracks schemaVersion and ignores definition order", () => {
    const defs = [...defaultRegistry().tools.values()];
    const base = createRegistry(defs);
    expect(base.version).toBe(defaultRegistry().version);
    const bumped = createRegistry(defs.map((d) => (d.name === "write_file" ? { ...d, schemaVersion: 2 } : d)));
    expect(bumped.version).not.toBe(base.version);
    const reordered = createRegistry([...defs].reverse());
    expect(reordered.version).toBe(base.version);
  });
});

describe("gateway schema parse (#15a)", () => {
  const root = tmp();
  writeFileSync(join(root, "a.txt"), "hi");

  test("unknown keys are rejected", () => {
    const v = check("read_file", { path: "a.txt", extra: 1 }, { registry: defaultRegistry(), mode: "build", projectRoot: root });
    expect(v.verdict).toBe("deny");
    expect(v.reason).toBe("unknown argument: extra");
  });

  test("existing deny strings win when the tool's own check also rejects", () => {
    expect(check("write_file", { path: "b.txt", content: "x", contentRef: "r" }, { registry: defaultRegistry(), mode: "build", projectRoot: root }).reason).toBe(
      "external contentRef is forbidden in write_file args",
    );
    expect(check("read_file", { path: 42 }, { registry: defaultRegistry(), mode: "build", projectRoot: root }).reason).toBe("path must be a non-empty string");
    expect(check("write_file", { path: "b.txt", content: "x", mode: "append" }, { registry: defaultRegistry(), mode: "build", projectRoot: root }).reason).toBe(
      "mode must be 'overwrite' or 'create_only'",
    );
  });

  test("a tool with resolve() is still schema-checked", () => {
    const schema = z.strictObject({ path: z.string(), n: z.number() });
    const lax: ToolDef = {
      ...readFileTool,
      name: "lax_read",
      inputSchema: schema,
      validate: deriveValidate(schema, () => null),
      resolve: () => ({ abs: join(root, "a.txt"), size: 2, exists: true, effectiveEffectClass: "read" }),
    };
    const registry = createRegistry([lax]);
    const bad = check("lax_read", { path: "a.txt", n: "nope" }, { mode: "build", projectRoot: root, registry });
    expect(bad.verdict).toBe("deny");
    expect(bad.reason).toBe("invalid argument n");
    expect(bad.schemaDetail).toContain("n:");
    expect(check("lax_read", { path: "a.txt", n: 1 }, { mode: "build", projectRoot: root, registry }).verdict).toBe("allow");
  });

  test("write_file mode: null is still accepted (legacy: null = absent), and stays out of the wire schema", () => {
    const v = check(
      "write_file",
      { path: "n.txt", content: "c", mode: null },
      { registry: defaultRegistry(), mode: "build", projectRoot: root, planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "file_write" } },
    );
    expect(v.verdict).toBe("allow");
    expect(wireSchemaJcs(writeFileTool)).not.toContain("null");
  });

  test("args are validated, not transformed", () => {
    const args = { path: "a.txt" };
    check("read_file", args, { registry: defaultRegistry(), mode: "build", projectRoot: root });
    expect(args).toEqual({ path: "a.txt" });
  });

  test("derived validate rejects unknown keys too", () => {
    expect(readFileTool.validate({ path: "a.txt", x: 1 }, root)).toBe("unknown argument: x");
  });
});

describe("envelope defaults from registry metadata (#15c)", () => {
  const reasonGraph = (maxEffectClass: "file_write" | "process_spawn"): GraphManifestSpec => ({
    id: "env-default",
    version: "1.0.0",
    tier: "plan",
    entryNodeId: "r",
    nodes: [
      { id: "r", kind: "reason", declaredEffectClass: maxEffectClass },
      { id: "s", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "r", to: "s" }],
  });

  test("default registry: same allowedTools as before M0.2", () => {
    const root = tmp();
    expect(desugarManifest(reasonGraph("file_write"), { registry: defaultRegistry(), projectRoot: root }).planEnvelope.allowedTools).toEqual([
      "ask_user",
      "current_time",
      "delete_path",
      "edit_file",
      "git_commit",
      "list_dir",
      "move_path",
      "read_file",
      "request_tool",
      "run_cmd",
      "search_corpus",
      "todo",
      "write_file",
    ]);
  });

  test("custom registry: autoGrant within rank only, never always-ask classes", () => {
    const root = tmp();
    const registry = createRegistry([
      readFileTool,
      writeFileTool,
      fakeTool({ name: "commit_manual", effectClass: "git_commit" }),
      fakeTool({ name: "git_commit_auto", effectClass: "git_commit", autoGrant: true }),
      fakeTool({ name: "spawn_auto", tier: "spawn", effectClass: "process_spawn", autoGrant: true }),
      fakeTool({ name: "net_auto", tier: "network", effectClass: "network_call", autoGrant: true }),
    ]);
    const atWrite = desugarManifest(reasonGraph("file_write"), { projectRoot: root, registry }).planEnvelope.allowedTools;
    expect([...atWrite].sort()).toEqual(["git_commit_auto", "read_file", "write_file"]);
    const atSpawn = desugarManifest(reasonGraph("process_spawn"), { projectRoot: root, registry }).planEnvelope.allowedTools;
    expect([...atSpawn].sort()).toEqual(["git_commit_auto", "read_file", "spawn_auto", "write_file"]);
  });
});

describe("registry pinning", () => {
  test("snapshots carry per-tool fingerprints; parity compares only the used tools", () => {
    const pinned = captureRegistrySnapshot(undefined, defaultRegistry());
    expect(pinned.registryVersion).toBe(defaultRegistry().version);
    expect(pinned.toolFingerprints?.write_file).toBe(toolFingerprint(writeFileTool));
    expect({ ...pinned.toolFingerprints }).toEqual(TOOL_FINGERPRINT_GOLDEN);
    expect(pinned.snapshotHash).toBe("92a54ec4960f00ef1a06f7b8b2095324f74ef422718c5c626a135267b5fb0630");

    const bumped = createRegistry([readFileTool, { ...writeFileTool, schemaVersion: 2 }]);
    const used = verifyRegistrySnapshotParity(pinned, undefined, bumped, ["read_file", "write_file"]);
    expect(used.ok).toBe(false);
    expect(!used.ok && used.changed).toEqual(["write_file"]);
    expect(verifyRegistrySnapshotParity(pinned, undefined, bumped, ["read_file"]).ok).toBe(true);

    const added = createRegistry([readFileTool, writeFileTool, fakeTool({ name: "extra" })]);
    expect(verifyRegistrySnapshotParity(pinned, undefined, added, ["read_file", "write_file"]).ok).toBe(true);

    expect(verifyRegistrySnapshotParity(pinned, undefined, defaultRegistry(), ["read_file", "ghost"]).ok).toBe(true);
    const removed = verifyRegistrySnapshotParity(pinned, undefined, createRegistry([readFileTool]), ["write_file"]);
    expect(removed.ok).toBe(false);
    expect(!removed.ok && removed.changed).toBeUndefined();
    expect(!removed.ok && removed.reason).toContain("write_file");

    const { registryVersion: _v, toolFingerprints: _f, ...legacy } = pinned;
    expect(verifyRegistrySnapshotParity(legacy, undefined, bumped, ["write_file"]).ok).toBe(true);
    const legacyEffect = createRegistry([readFileTool, { ...writeFileTool, effectClass: "process_spawn" }]);
    expect(verifyRegistrySnapshotParity(legacy, undefined, legacyEffect, ["write_file"]).ok).toBe(false);
  });

  async function pausedWrite(runId: string, registry = defaultRegistry()) {
    const base = tmp();
    const root = join(base, "proj");
    const ext = join(base, "ext");
    const stateDir = join(base, "state");
    for (const d of [root, ext, stateDir]) mkdirSync(d);
    const db = openLog(join(base, "runs.db"));
    const manifest = buildDirectGraph({ id: runId, tool: "write_file", args: { path: join(ext, "o.txt"), content: "ok" } });
    const common = { mode: "build" as const, projectRoot: root, outsideRootPolicy: { allowedRoots: [ext] }, stateDir };
    const paused = await runGraph(db, runId, manifest, { ...common, registry, approvePlan: true });
    expect(paused.pauseReason).toBe("awaiting-ask");
    return { db, common, ext };
  }

  test("a harness upgrade that adds a tool does not break a paused run", async () => {
    const { db, common, ext } = await pausedWrite("add-run");
    try {
      const upgraded = createRegistry([readFileTool, writeFileTool, fakeTool({ name: "brand_new" })]);
      const res = await resumeGraph(db, "add-run", { ...common, humanApprovalId: "a1", registry: upgraded });
      expect(res.status).toBe("succeeded");
      expect(readFileSync(join(ext, "o.txt"), "utf8")).toBe("ok");
    } finally {
      db.close();
    }
  });

  test("an unused tool changing or disappearing does not break a paused run", async () => {
    const pinnedWith = createRegistry([readFileTool, writeFileTool, fakeTool({ name: "side" })]);
    const { db, common } = await pausedWrite("unused-run", pinnedWith);
    try {
      const res = await resumeGraph(db, "unused-run", { ...common, humanApprovalId: "a1", registry: defaultRegistry() });
      expect(res.status).toBe("succeeded");
    } finally {
      db.close();
    }
  });

  test("a used tool that changed asks for re-approval, then re-pins and continues", async () => {
    const { db, common, ext } = await pausedWrite("chg-run");
    try {
      const bumped = createRegistry([readFileTool, { ...writeFileTool, schemaVersion: 2 }]);
      const asked = await resumeGraph(db, "chg-run", { ...common, humanApprovalId: "a1", registry: bumped });
      expect(asked.status).toBe("paused");
      expect(asked.pauseReason).toBe("registry-changed");
      expect(asked.registryChanged).toEqual(["write_file"]);
      expect((db.query("SELECT status FROM runs WHERE id = ?").get("chg-run") as { status: string }).status).toBe("paused");

      const res = await resumeGraph(db, "chg-run", {
        ...common,
        humanApprovalId: "a1",
        registry: bumped,
        ackRegistryChange: true,
      });
      expect(res.status).toBe("succeeded");
      expect(readFileSync(join(ext, "o.txt"), "utf8")).toBe("ok");
      const kinds = res.events.map((e) => e.kind);
      expect(kinds).toContain("plan.registry_changed");
      expect(kinds).toContain("plan.registry_repinned");
    } finally {
      db.close();
    }
  });

  test("a used tool that was removed fails the run, naming the tool", async () => {
    const { db, common } = await pausedWrite("rm-run");
    try {
      const res = await resumeGraph(db, "rm-run", {
        ...common,
        humanApprovalId: "a1",
        registry: createRegistry([readFileTool]),
        ackRegistryChange: true,
      });
      expect(res.status).toBe("failed");
      expect(res.reason).toBe("registry_invalidated");
      const failed = res.events.find((e) => e.kind === "run.failed")!;
      expect(failed.payload).toContain("write_file");
    } finally {
      db.close();
    }
  });

  test("a run paused at plan approval resumes under a registry with an extra tool", async () => {
    const base = tmp();
    const root = join(base, "proj");
    const ext = join(base, "ext");
    const stateDir = join(base, "state");
    for (const d of [root, ext, stateDir]) mkdirSync(d);
    const db = openLog(join(base, "runs.db"));
    try {
      const manifest = buildDirectGraph({ id: "plan-pin", tool: "write_file", args: { path: join(ext, "o.txt"), content: "ok" } });
      const common = { mode: "build" as const, projectRoot: root, outsideRootPolicy: { allowedRoots: [ext] }, stateDir };
      const paused = await runGraph(db, "plan-pin", manifest, common);
      expect(paused.pauseReason).toBe("awaiting-plan-approval");
      const upgraded = createRegistry([readFileTool, writeFileTool, fakeTool({ name: "brand_new" })]);
      const approved = await resumeGraph(db, "plan-pin", { ...common, approvePlan: true, registry: upgraded });
      expect(approved.pauseReason).toBe("awaiting-ask");
      const done = await resumeGraph(db, "plan-pin", { ...common, humanApprovalId: "a1", registry: upgraded });
      expect(done.status).toBe("succeeded");
    } finally {
      db.close();
    }
  });

  test("a tool added by an upgrade is adopted through the amendment ask, then pinned", async () => {
    const base = tmp();
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    for (const d of [root, stateDir]) mkdirSync(d);
    writeFileSync(join(root, "hello.txt"), "hi");
    const db = openLog(join(base, "runs.db"));
    try {
      const common = { mode: "build" as const, projectRoot: root, stateDir };
      const manifest: GraphManifestSpec = {
        id: "adopt",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "loop-1",
        nodes: [
          { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 20, terminationCondition: { op: "eq", path: "done", value: true } },
          { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "loop-1", to: "stop-1" }],
      };
      const readLoop = async () => ({ proposals: [{ tool: "read_file", args: { path: "hello.txt" } }], stopReason: "continue" as const });
      const p = await runGraph(db, "adopt", manifest, { ...common, maxSteps: 2, repeatedCallWarn: 99, repeatedCallPause: 99, provider: scripted(readLoop) });
      expect(p.pauseReason).toBe("budget_threshold");

      const brandNew = fakeTool({ name: "brand_new", effectClass: "file_write", run: () => ({ ok: true }) });
      const upgraded = createRegistry([...defaultRegistry().tools.values(), brandNew]);
      let turn = 0;
      const h = async () =>
        ++turn === 1
          ? { proposals: [{ tool: "brand_new", args: {} }], stopReason: "continue" as const }
          : { finalAnswer: "done", stopReason: "completed" as const };
      const asked = await resumeGraph(db, "adopt", { ...common, registry: upgraded, budgetGrant: { grantSteps: 5 }, provider: scripted(h) });
      expect(asked.pauseReason).toBe("awaiting-amendment");
      const ran = await resumeGraph(db, "adopt", { ...common, registry: upgraded, approveAmendment: true, humanApprovalId: "x1", provider: scripted(h) });
      expect(ran.status).toBe("paused");
      expect(ran.events.some((e) => e.kind === "tool.result" && e.payload.includes('"brand_new"'))).toBe(true);

      const changed = createRegistry([...defaultRegistry().tools.values(), { ...brandNew, schemaVersion: 2 }]);
      const again = await resumeGraph(db, "adopt", { ...common, registry: changed, humanApprovalId: "x2", provider: scripted(h) });
      expect(again.pauseReason).toBe("registry-changed");
      expect(again.registryChanged).toEqual(["brand_new"]);
    } finally {
      db.close();
    }
  });

  test("a pre-M0 paused fixture resumes unchanged under a registry with an extra tool", async () => {
    const fx = FIXTURES.find((f) => f.name === "paused-at-ask")!;
    const dir = join(import.meta.dir, "fixtures", "pre-m0", fx.name);
    const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as { expected: { status: string; events: NormEvent[] } };
    const copy = tmp();
    cpSync(dir, copy, { recursive: true, preserveTimestamps: true });
    const db = openLog(join(copy, "runs.db"));
    try {
      const registry = createRegistry([readFileTool, writeFileTool, fakeTool({ name: "brand_new" })]);
      const got = await resumeFixture(
        { db, root: join(copy, "proj"), stateDir: join(copy, "state") },
        { ...fx, resume: { ...fx.resume, opts: { ...fx.resume.opts, registry } } },
      );
      expect(got.status).toBe(meta.expected.status);
      expect(got.events).toEqual(meta.expected.events);
    } finally {
      db.close();
    }
  });

  test("a custom registry flows through dispatch (no global lookups)", async () => {
    const base = tmp();
    const root = join(base, "proj");
    mkdirSync(root);
    writeFileSync(join(root, "a.txt"), "hi");
    const echo: ToolDef = { ...readFileTool, name: "echo_read", description: "Read a file (alias)." };
    const registry = createRegistry([readFileTool, writeFileTool, echo]);
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "echo-run", buildDirectGraph({ id: "echo", tool: "echo_read", args: { path: "a.txt" } }), {
        mode: "build",
        projectRoot: root,
        registry,
      });
      expect(out.status).toBe("succeeded");
      expect(out.events.some((e) => e.kind === "tool.result" && e.payload.includes('"echo_read"'))).toBe(true);
      await expect(
        runGraph(db, "echo-default", buildDirectGraph({ id: "echo2", tool: "echo_read", args: { path: "a.txt" } }), {
          mode: "build",
          projectRoot: root,
        }),
      ).rejects.toThrow(/unknown tool/);
    } finally {
      db.close();
    }
  });
});
