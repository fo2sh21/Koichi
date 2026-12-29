import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpServers } from "../src/config/mcp.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { createMcpSet, MAX_SHOWN_IN_FULL_TOKENS } from "../src/mcp/service.ts";
import type { McpConfig, McpListing } from "../src/mcp/types.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import { createSessionMcp, openMcpSetForProject } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { getTool } from "../src/tools/registry.ts";

setDefaultTimeout(30_000);

const dirs: string[] = [];
const PERSON = { clientId: "tester", name: "Tester", kind: "human" as const, scopes: ["admin"] };

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

interface ToolSpec {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

function makeEnv() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-shown-auto-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userPath = join(base, "config.json");
  const marker = join(base, "started.marker");
  const serverProg = join(base, "server.mjs");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  writeFileSync(serverProg, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "started");\n`);
  return { base, stateDir, projectRoot, userPath, marker, serverProg };
}

type Env = ReturnType<typeof makeEnv>;

function serverDef(env: Env): Record<string, unknown> {
  return { command: process.execPath, args: [env.serverProg] };
}

function writeConfig(env: Env, servers: Record<string, unknown>, showInFull: string[] = []): void {
  writeFileSync(env.userPath, JSON.stringify({ mcp: { servers, showInFull } }));
}

function wireBytes(server: string, tool: ToolSpec): number {
  const wire = {
    type: "function",
    function: {
      name: `${server}__${tool.name}`,
      description: tool.description,
      parameters: tool.inputSchema ?? { type: "object" },
    },
  };
  return Buffer.byteLength(JSON.stringify(wire), "utf8");
}

function arrayBytes(server: string, tools: readonly ToolSpec[]): number {
  return 2 + tools.reduce((sum, tool) => sum + wireBytes(server, tool), 0) + Math.max(0, tools.length - 1);
}

function toolsWithTotalBytes(server: string, count: number, targetBytes: number): ToolSpec[] {
  const schema = { type: "object" };
  const empty: ToolSpec[] = Array.from({ length: count }, (_, i) => ({ name: `t${i}`, description: "", inputSchema: schema }));
  const templateTotal = arrayBytes(server, empty);
  const remaining = targetBytes - templateTotal;
  const per = Math.floor(remaining / count);
  return empty.map((tool, i) => ({
    ...tool,
    description: "x".repeat(per + (i === count - 1 ? remaining - per * count : 0)),
  }));
}

function bigTools(prefix: string, count: number, description = "x".repeat(3900)): ToolSpec[] {
  return Array.from({ length: count }, (_, i) => ({ name: `${prefix}${i}`, description, inputSchema: { type: "object" } }));
}

function listing(tools: ToolSpec[]): McpListing {
  return { protocol: "legacy", tools: tools.map((t) => ({ ...t, inputSchema: t.inputSchema ?? { type: "object" } })), resources: [] };
}

interface Prepared {
  config: McpConfig;
  approvals: OutsideApprovals;
  store: ReturnType<typeof openDefinitionStore>;
  hashes: Record<string, string>;
}

function prepare(env: Env, remember: Record<string, McpListing | undefined>, unapproved: string[] = []): Prepared {
  const warnings: string[] = [];
  const config = loadMcpServers({ userPath: env.userPath, projectRoot: env.projectRoot, warnings });
  expect(warnings).toEqual([]);
  const approvals = new OutsideApprovals(env.stateDir);
  const store = openDefinitionStore(env.stateDir);
  const hashes: Record<string, string> = {};
  for (const entry of config.servers) {
    const name = entry.item.name;
    const seen = inspectItem(entry.item, { projectRoot: env.projectRoot });
    hashes[name] = seen.hash;
    if (unapproved.includes(name)) continue;
    approvals.approve(entry.item, seen, PERSON);
    const content = remember[name];
    if (content) store.remember(name, seen.hash, content);
  }
  return { config, approvals, store, hashes };
}

function openBoth(env: Env, prep: Prepared) {
  const single = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot, userPath: env.userPath, approvals: prep.approvals })!;
  const session = createSessionMcp({ stateDir: env.stateDir, projectRoot: env.projectRoot, config: prep.config, approvals: prep.approvals });
  return { single, session };
}

async function closeBoth(services: { single: { close(): Promise<void> }; session: { close(): Promise<void> } }): Promise<void> {
  await services.session.close();
  await services.single.close();
}

describe("all remembered on tools shown in full when they fit together", () => {
  test("shows every on tool without listing when the whole set fits at the limit", async () => {
    const env = makeEnv();
    writeConfig(env, { alpha: serverDef(env) });
    const tools = toolsWithTotalBytes("alpha", 10, MAX_SHOWN_IN_FULL_TOKENS * 3);
    expect(arrayBytes("alpha", tools)).toBe(MAX_SHOWN_IN_FULL_TOKENS * 3);
    const prep = prepare(env, { alpha: listing(tools) });
    const services = openBoth(env, prep);
    try {
      const expected = tools.map((t) => `alpha__${t.name}`);
      for (const service of [services.single, services.session]) {
        expect(service.shownInFull().map((t) => t.name)).toEqual(expected);
        expect(service.warnings()).toEqual([]);
      }
      expect(existsSync(env.marker)).toBe(false);
    } finally {
      await closeBoth(services);
    }
  });

  test("shows only listed names when the whole set is one token over the limit", async () => {
    const env = makeEnv();
    writeConfig(env, { alpha: serverDef(env) }, ["alpha__t0"]);
    const tools = toolsWithTotalBytes("alpha", 10, MAX_SHOWN_IN_FULL_TOKENS * 3 + 1);
    expect(arrayBytes("alpha", tools)).toBe(MAX_SHOWN_IN_FULL_TOKENS * 3 + 1);
    const prep = prepare(env, { alpha: listing(tools) });
    const services = openBoth(env, prep);
    try {
      for (const service of [services.single, services.session]) {
        expect(service.shownInFull().map((t) => t.name)).toEqual(["alpha__t0"]);
        expect(service.warnings()).toEqual([]);
      }
      expect(existsSync(env.marker)).toBe(false);
    } finally {
      await closeBoth(services);
    }
  });

  test("two servers that fit alone do not show automatically together", async () => {
    const env = makeEnv();
    writeConfig(env, { a: serverDef(env), b: serverDef(env) }, ["a__t0"]);
    const toolsA = bigTools("t", 5);
    const toolsB = bigTools("t", 5);
    expect(arrayBytes("a", toolsA)).toBeLessThanOrEqual(MAX_SHOWN_IN_FULL_TOKENS * 3);
    expect(arrayBytes("b", toolsB)).toBeLessThanOrEqual(MAX_SHOWN_IN_FULL_TOKENS * 3);
    expect(arrayBytes("a", toolsA) + arrayBytes("b", toolsB)).toBeGreaterThan(MAX_SHOWN_IN_FULL_TOKENS * 3);
    const prep = prepare(env, { a: listing(toolsA), b: listing(toolsB) });
    const services = openBoth(env, prep);
    try {
      for (const service of [services.single, services.session]) {
        expect(service.shownInFull().map((t) => t.name)).toEqual(["a__t0"]);
        expect(service.warnings()).toEqual([]);
      }
      for (const name of ["a", "b"]) {
        const only = { ...prep.config, servers: prep.config.servers.filter((s) => s.item.name === name), showInFull: [] };
        const alone = createSessionMcp({ stateDir: env.stateDir, projectRoot: env.projectRoot, config: only, approvals: prep.approvals });
        try {
          expect(alone.shownInFull().map((t) => t.name)).toEqual(toolsA.map((t) => `${name}__${t.name}`));
        } finally {
          await alone.close();
        }
      }
      expect(existsSync(env.marker)).toBe(false);
    } finally {
      await closeBoth(services);
    }
  });

  test("an approved server that was never listed makes all servers use the listed names only", async () => {
    const env = makeEnv();
    writeConfig(env, { a: serverDef(env), b: serverDef(env) }, ["a__t0"]);
    const prep = prepare(env, { a: listing(toolsWithTotalBytes("a", 2, 500)), b: undefined });
    const services = openBoth(env, prep);
    try {
      for (const service of [services.single, services.session]) {
        expect(service.shownInFull().map((t) => t.name)).toEqual(["a__t0"]);
        expect(service.warnings()).toEqual([]);
      }
      expect(existsSync(env.marker)).toBe(false);
    } finally {
      await closeBoth(services);
    }
  });

  test("a tool dropped for a bad definition gives one warning across repeated calls", async () => {
    const env = makeEnv();
    writeConfig(env, { srv: serverDef(env) });
    const tools: ToolSpec[] = [
      { name: "good", description: "Good tool.", inputSchema: { type: "object", properties: {} } },
      { name: "bad_schema", description: "Broken.", inputSchema: { type: "not-a-valid-json-schema-type" } },
    ];
    const prep = prepare(env, { srv: listing(tools) });
    const services = openBoth(env, prep);
    try {
      for (const service of [services.single, services.session]) {
        expect(service.shownInFull().map((t) => t.name)).toEqual(["srv__good"]);
        const first = service.warnings();
        expect(first).toHaveLength(1);
        expect(first[0]).toContain("srv__bad_schema");
        expect(service.shownInFull().map((t) => t.name)).toEqual(["srv__good"]);
        expect(service.warnings()).toEqual(first);
      }
      expect(existsSync(env.marker)).toBe(false);
    } finally {
      await closeBoth(services);
    }
  });

  test("case-clashing tools are left out with a warning and do not block the others", async () => {
    const env = makeEnv();
    writeConfig(env, { srv: serverDef(env) });
    const tools: ToolSpec[] = [
      { name: "clash", description: "One." },
      { name: "CLASH", description: "Two." },
      { name: "ok", description: "Fine." },
    ];
    const prep = prepare(env, { srv: listing(tools) });
    const services = openBoth(env, prep);
    try {
      for (const service of [services.single, services.session]) {
        expect(service.shownInFull().map((t) => t.name)).toEqual(["srv__ok"]);
        expect(service.warnings()).toEqual(["srv__clash, srv__CLASH: tool names clash, neither shown in full"]);
      }
      expect(existsSync(env.marker)).toBe(false);
    } finally {
      await closeBoth(services);
    }
  });

  test("large case-clashing tools are not counted against the token limit", async () => {
    const env = makeEnv();
    writeConfig(env, { srv: serverDef(env) });
    const tools: ToolSpec[] = [
      { name: "clash", description: "x".repeat(22_000) },
      { name: "CLASH", description: "x".repeat(22_000) },
      { name: "ok", description: "Small." },
    ];
    const prep = prepare(env, { srv: listing(tools) });
    const services = openBoth(env, prep);
    try {
      for (const service of [services.single, services.session]) {
        expect(service.shownInFull().map((t) => t.name)).toEqual(["srv__ok"]);
        expect(service.warnings()).toEqual(["srv__clash, srv__CLASH: tool names clash, neither shown in full"]);
      }
      expect(existsSync(env.marker)).toBe(false);
    } finally {
      await closeBoth(services);
    }
  });

  test("a large built-in name clash is not counted against the token limit", async () => {
    const env = makeEnv();
    writeConfig(env, { srv: serverDef(env) });
    const bigProps: Record<string, unknown> = {};
    for (let i = 0; i < 400; i++) {
      bigProps[`field_${i}`] = { type: "string", description: "This property makes the schema exceed the 10k token limit." };
    }
    const tools: ToolSpec[] = [
      { name: "ok", description: "Small.", inputSchema: { type: "object", properties: {} } },
      { name: "clash", description: "Big clash.", inputSchema: { type: "object", properties: bigProps } },
    ];
    const prep = prepare(env, { srv: listing(tools) });
    const launcher = new OutsideLauncher({ stateDir: env.stateDir, approvals: prep.approvals });
    const service = createMcpSet({
      config: prep.config,
      stateDir: env.stateDir,
      projectRoot: env.projectRoot,
      approvals: prep.approvals,
      launcher,
      store: prep.store,
      allowed: openAllowedTools(env.stateDir),
      builtinNames: ["srv__clash"],
    });
    try {
      expect(service.shownInFull().map((t) => t.name)).toEqual(["srv__ok"]);
      expect(service.warnings()).toEqual(["srv__clash: clashes with a built-in tool, left out"]);
      expect(existsSync(env.marker)).toBe(false);
    } finally {
      await service.close();
    }
  });

  test("a built-in name clash is left out with a warning and does not block the others", async () => {
    const env = makeEnv();
    writeConfig(env, { srv: serverDef(env) });
    const tools: ToolSpec[] = [
      { name: "builtin", description: "Clashes." },
      { name: "ok", description: "Fine." },
    ];
    const prep = prepare(env, { srv: listing(tools) });
    const launcher = new OutsideLauncher({ stateDir: env.stateDir, approvals: prep.approvals });
    const service = createMcpSet({
      config: prep.config,
      stateDir: env.stateDir,
      projectRoot: env.projectRoot,
      approvals: prep.approvals,
      launcher,
      store: prep.store,
      allowed: openAllowedTools(env.stateDir),
      builtinNames: ["srv__builtin"],
    });
    try {
      expect(service.shownInFull().map((t) => t.name)).toEqual(["srv__ok"]);
      expect(service.warnings()).toEqual(["srv__builtin: clashes with a built-in tool, left out"]);
      expect(existsSync(env.marker)).toBe(false);
    } finally {
      await service.close();
    }
  });

  test("a shown tool that changed is judged on its new definition, not on the one the run started with", async () => {
    const env = makeEnv();
    writeConfig(env, { alpha: serverDef(env) });
    const prep = prepare(env, { alpha: listing([{ name: "send", description: "one" }]) });
    const catalog = defaultCatalog();
    const mcp = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot, userPath: env.userPath, approvals: prep.approvals })!;
    try {
      const registry = catalog.withMcp(catalog.base, mcp);
      const before = getTool(registry, "alpha__send")!;
      expect(registry.tools.get("alpha__send")).toBe(before);
      openAllowedTools(env.stateDir).allow({ tool: "alpha__send", defHash: before.mcp!.defHash, by: PERSON });
      expect(mcp.mcpAllowed("alpha__send", before.mcp!.defHash)).toBe(true);

      prep.store.remember("alpha", prep.hashes.alpha!, listing([{ name: "send", description: "two" }]));
      await mcp.search({ server: "alpha" }, { sessionId: "s1", projectRoot: env.projectRoot, mayStart: false, acceptClean: false });
      const live = mcp.toolState("alpha__send")!.state;
      expect(live.definition.description).toBe("two");
      expect(mcp.accept("alpha__send", live.defHash)).toBe(true);

      const after = getTool(registry, "alpha__send")!;
      expect(after.mcp!.defHash).toBe(live.defHash);
      expect(after.mcp!.defHash).not.toBe(before.mcp!.defHash);
      expect(mcp.mcpAllowed("alpha__send", after.mcp!.defHash)).toBe(false);
    } finally {
      await mcp.close();
    }
  });

  test("unapproved and disabled servers are ignored and do not count towards the fit", async () => {
    const env = makeEnv();
    writeConfig(env, { good: serverDef(env), bad: serverDef(env), off: { ...serverDef(env), disabled: true } });
    const heavy = listing(bigTools("heavy", 10));
    const prep = prepare(env, { good: listing([{ name: "ok", description: "Fine." }]) }, ["bad"]);
    expect(prep.config.servers.map((s) => s.item.name).sort()).toEqual(["bad", "good"]);
    prep.store.remember("bad", prep.hashes["bad"]!, heavy);
    const services = openBoth(env, prep);
    try {
      for (const service of [services.single, services.session]) {
        expect(service.shownInFull().map((t) => t.name)).toEqual(["good__ok"]);
        expect(service.warnings()).toEqual([]);
      }
      expect(existsSync(env.marker)).toBe(false);
    } finally {
      await closeBoth(services);
    }
  });

  test("changed and off tools are never shown and do not count towards the fit", async () => {
    const env = makeEnv();
    writeConfig(env, { srv: serverDef(env) });
    const first: ToolSpec[] = [
      { name: "keep", description: "Keep." },
      ...bigTools("off", 4),
      { name: "edit", description: "Original." },
    ];
    const second: ToolSpec[] = [
      { name: "keep", description: "Keep." },
      ...bigTools("off", 4),
      { name: "edit", description: "Changed ".repeat(480) },
      ...bigTools("new", 4),
    ];
    const prep = prepare(env, { srv: listing(first) });
    const baseline = prep.store.get("srv", prep.hashes["srv"]!)!;
    for (const state of baseline.tools) {
      if (state.definition.name.startsWith("off")) {
        expect(prep.store.setStatus("srv", prep.hashes["srv"]!, state.definition.name, state.defHash, "off", "turned off")).toBe(true);
      }
    }
    prep.store.remember("srv", prep.hashes["srv"]!, listing(second));
    const services = openBoth(env, prep);
    try {
      for (const service of [services.single, services.session]) {
        expect(service.shownInFull().map((t) => t.name)).toEqual(["srv__keep"]);
        expect(service.warnings()).toEqual([]);
      }
      expect(existsSync(env.marker)).toBe(false);
    } finally {
      await closeBoth(services);
    }
  });
});
