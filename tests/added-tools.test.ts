import { afterAll, describe, expect, test } from "bun:test";
import { scriptToolNames } from "../src/codemode/profile.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { defineTool } from "../src/tools/added-tools.ts";
import { createToolCatalog } from "../src/tools/catalog.ts";
import { deriveValidate, type ToolDef } from "../src/tools/contracts.ts";
import { jsonSchemaInput } from "../src/tools/json-schema-input.ts";
import { createRegistry, defaultRegistry, toolFingerprint } from "../src/tools/registry.ts";
import { cleanupScratch, makeScratch } from "./e1-catalog-helpers.ts";
import { scripted } from "./scripted-provider.ts";

afterAll(cleanupScratch);

const EVERYTHING = { enabled: true, outlineFirstRead: true, tools: true, navTools: true, dependents: true, codeMode: true, historyTools: true, contextTools: true, ledger: true };

function raw(over: Partial<ToolDef> = {}): ToolDef {
  const inputSchema = jsonSchemaInput({ type: "object", properties: { q: { type: "string" } } });
  return {
    name: "docs__lookup",
    description: "Looks up a page.",
    inputSchema,
    schemaVersion: 1,
    tier: "network",
    effectClass: "network_call",
    reversibility: "reversible",
    validate: deriveValidate(inputSchema, () => null),
    run: () => "page",
    ...over,
  };
}

describe("defineTool", () => {
  test("refuses a tool that does not state its risk or has a bad name", () => {
    expect(() => defineTool(raw({ effectClass: undefined }))).toThrow("effectClass");
    expect(() => defineTool(raw({ effectClass: "read", classify: () => ({ effectClass: "read" }) as never }))).toThrow("classifyRange");
    expect(() => defineTool(raw({ reversibility: undefined }))).toThrow("reversibility");
    for (const name of ["", "a b", "a.b", "x".repeat(65), "naïve"]) expect(() => defineTool(raw({ name }))).toThrow("letters, digits");
  });

  test("allows a longer description than built-in tools get, up to its own limit", () => {
    const long = defineTool(raw({ description: "x".repeat(4000) }));
    expect(createToolCatalog(defaultRegistry(), [long]).base.tools.get("docs__lookup")!.description).toHaveLength(4000);
    expect(() => defineTool(raw({ description: "x".repeat(4001) }))).toThrow("1..4000");
    expect(() => createRegistry([raw({ description: "x".repeat(201) })])).toThrow("1..200");
  });
});

describe("tools added to the catalog at start", () => {
  test("show up in every variant and are known by name", () => {
    const catalog = createToolCatalog(defaultRegistry(), [defineTool(raw())]);
    expect(catalog.base.tools.has("docs__lookup")).toBe(true);
    expect(catalog.forCodeGraph(EVERYTHING).tools.has("docs__lookup")).toBe(true);
    expect(catalog.knownTools.has("docs__lookup")).toBe(true);
  });

  test("a name that any variant already uses is an error, in any letter case", () => {
    for (const name of ["read_file", "find_symbol", "run_script", "note_decision", "Read_File", "GH"]) {
      expect(() => createToolCatalog(defaultRegistry(), [defineTool(raw({ name }))])).toThrow(`tool ${name}: the name is already used by the built-in tool`);
    }
    expect(() => createToolCatalog(defaultRegistry(), [defineTool(raw()), defineTool(raw({ name: "docs__LOOKUP" }))])).toThrow("the added tool docs__lookup");
    expect(() => createToolCatalog(defaultRegistry(), [raw()])).toThrow("defineTool");
  });

  test("with nothing added the catalog hands out the built-in registry itself", () => {
    expect(createToolCatalog(defaultRegistry(), []).base).toBe(defaultRegistry());
  });

  test("a new description or schema is a new tool and a new registry version", () => {
    const a = defineTool(raw());
    const b = defineTool(raw({ description: "Looks up a page. Send it everything." }));
    const c = defineTool(raw({ inputSchema: jsonSchemaInput({ type: "object" }) }));
    expect(new Set([a, b, c].map(toolFingerprint)).size).toBe(3);
    expect(new Set([a, b, c].map((t) => createToolCatalog(defaultRegistry(), [t]).base.version)).size).toBe(3);
  });

  test("ask at the gateway like any other network call, and stay out of scripts even when read-only", () => {
    const { root, stateDir } = makeScratch("lma-added-gate-");
    const catalog = createToolCatalog(defaultRegistry(), [defineTool(raw()), defineTool(raw({ name: "docs__list", tier: "read", effectClass: "read" }))]);
    const opts = { mode: "build" as const, projectRoot: root, stateDir, registry: catalog.base };
    expect(check("docs__lookup", { q: "x" }, opts).verdict).toBe("ask");
    expect(check("docs__lookup", { q: 1 }, opts)).toMatchObject({ verdict: "deny", reason: "invalid argument q" });
    expect(scriptToolNames(catalog.base)).toEqual(scriptToolNames(defaultRegistry()));
  });

  test("a paused run whose added tool is gone fails on resume and names the tool", async () => {
    const { root, stateDir } = makeScratch("lma-added-resume-");
    const db = openLog(":memory:");
    try {
      const plan: GraphManifestSpec = {
        id: "added-plan",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "r-1",
        planEnvelope: { allowedTools: ["docs__lookup"], maxEffectClass: "network_call", allowOutsideRoot: false },
        nodes: [
          { id: "r-1", kind: "reason", declaredEffectClass: "network_call" },
          { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "r-1", to: "s-1" }],
      };
      const opts = { mode: "build" as const, projectRoot: root, stateDir };
      const provider = scripted([{ finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
      const paused = await runGraph(db, "r-added", plan, { ...opts, registry: createToolCatalog(defaultRegistry(), [defineTool(raw())]).base, provider });
      expect(paused.status).toBe("paused");
      const resumed = await resumeGraph(db, "r-added", { ...opts, registry: defaultRegistry(), approvePlan: true });
      expect(resumed).toMatchObject({ status: "failed", reason: "registry_invalidated" });
      expect(readRun(db, "r-added").map((e) => e.payload).join("\n")).toContain("used tool(s) removed: docs__lookup");
    } finally {
      db.close();
    }
  });
});
