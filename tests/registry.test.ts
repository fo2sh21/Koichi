import { afterAll, describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
import { createRegistry, defaultRegistry, wireSchemaJcs } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { WIRE_SCHEMA_GOLDEN, DEFAULT_REGISTRY_VERSION } from "./golden/registry-golden.ts";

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
    const base = createRegistry([readFileTool, writeFileTool]);
    expect(base.version).toBe(defaultRegistry().version);
    const bumped = createRegistry([readFileTool, { ...writeFileTool, schemaVersion: 2 }]);
    expect(bumped.version).not.toBe(base.version);
    const reordered = createRegistry([writeFileTool, readFileTool]);
    expect(reordered.version).toBe(base.version);
  });
});

describe("gateway schema parse (#15a)", () => {
  const root = tmp();
  writeFileSync(join(root, "a.txt"), "hi");

  test("unknown keys are rejected", () => {
    const v = check("read_file", { path: "a.txt", extra: 1 }, { mode: "build", projectRoot: root });
    expect(v.verdict).toBe("deny");
    expect(v.reason).toBe("unknown argument: extra");
  });

  test("existing deny strings win when the tool's own check also rejects", () => {
    expect(check("write_file", { path: "b.txt", content: "x", contentRef: "r" }, { mode: "build", projectRoot: root }).reason).toBe(
      "external contentRef is forbidden in write_file args",
    );
    expect(check("read_file", { path: 42 }, { mode: "build", projectRoot: root }).reason).toBe("path must be a non-empty string");
    expect(check("write_file", { path: "b.txt", content: "x", mode: "append" }, { mode: "build", projectRoot: root }).reason).toBe(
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
      { mode: "build", projectRoot: root, planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "file_write" } },
    );
    expect(v.verdict).toBe("allow");
    expect(wireSchemaJcs(writeFileTool)).not.toContain("null");
  });

  test("args are validated, not transformed", () => {
    const args = { path: "a.txt" };
    check("read_file", args, { mode: "build", projectRoot: root });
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
    expect(desugarManifest(reasonGraph("file_write"), { projectRoot: root }).planEnvelope.allowedTools).toEqual([
      "read_file",
      "write_file",
    ]);
  });

  test("custom registry: autoGrant within rank only, never always-ask classes", () => {
    const root = tmp();
    const registry = createRegistry([
      readFileTool,
      writeFileTool,
      fakeTool({ name: "git_commit", effectClass: "git_commit" }),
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
  test("new snapshots carry registryVersion; snapshots without it use the entry rule only", () => {
    const pinned = captureRegistrySnapshot();
    expect(pinned.registryVersion).toBe(defaultRegistry().version);
    const sameEntriesOtherSchema = createRegistry([readFileTool, { ...writeFileTool, schemaVersion: 2 }]);
    const live = verifyRegistrySnapshotParity(pinned, undefined, sameEntriesOtherSchema);
    expect(live.ok).toBe(false);
    const { registryVersion: _v, ...legacy } = pinned;
    expect(verifyRegistrySnapshotParity(legacy, undefined, sameEntriesOtherSchema).ok).toBe(true);
    // The pre-M0 fixture hash is unchanged.
    expect(pinned.snapshotHash).toBe("dcfc8a89a4e47213d980fb24e7555e96f64c7759db38216561a6d9fc9da9cf32");
  });

  test("resume refuses when the live registry version differs from the pinned one", async () => {
    const base = tmp();
    const root = join(base, "proj");
    const ext = join(base, "ext");
    const stateDir = join(base, "state");
    for (const d of [root, ext, stateDir]) mkdirSync(d);
    const db = openLog(join(base, "runs.db"));
    try {
      const manifest = buildDirectGraph({ id: "pin", tool: "write_file", args: { path: join(ext, "o.txt"), content: "ok" } });
      const common = { mode: "build" as const, projectRoot: root, outsideRootPolicy: { allowedRoots: [ext] }, stateDir };
      const paused = await runGraph(db, "pin-run", manifest, common);
      expect(paused.status).toBe("paused");
      const other = createRegistry([readFileTool, { ...writeFileTool, schemaVersion: 2 }]);
      const res = await resumeGraph(db, "pin-run", { ...common, humanApprovalId: "a1", registry: other });
      expect(res.status).toBe("failed");
      expect(res.reason).toBe("registry_invalidated");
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

void readFileSync;
