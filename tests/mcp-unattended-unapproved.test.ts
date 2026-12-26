import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { MCP_SEARCH_TOOL } from "../src/mcp/types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { openMcpSetForProject } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const dirs: string[] = [];
const saved = process.env[USER_CONFIG_ENV];

afterEach(() => {
  if (saved === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = saved;
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeEnv() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-unattended-unapproved-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userConfig = join(base, "config.json");
  const marker = join(base, "server-started.txt");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  const script = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started")`;
  writeFileSync(
    userConfig,
    JSON.stringify({ mcp: { servers: { s: { command: process.execPath, args: ["-e", script] } } } }),
  );
  process.env[USER_CONFIG_ENV] = userConfig;
  return { base, stateDir, projectRoot, userConfig, marker };
}

describe("an unattended run that meets an unapproved server", () => {
  test("is told the server is not approved and cannot be approved in this run, and nothing starts or asks", async () => {
    const env = makeEnv();
    const catalog = defaultCatalog();
    for (const spec of [{ name: "smart", smart: true, tier: undefined }, { name: "auto", smart: false, tier: "auto" as const }]) {
      const mcp = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot, userPath: env.userConfig })!;
      const reg = catalog.withMcp(catalog.base, mcp);
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "tc-1", name: MCP_SEARCH_TOOL, args: { server: "s" } }] }),
        stubTurn({ text: "done" }),
      ]);
      const db = openLog(join(env.base, `runs-${spec.name}.db`));
      const runId = `run-${spec.name}`;
      try {
        await runGraph(
          db,
          runId,
          buildReActGraph({
            id: `g-${spec.name}`,
            prompt: "search s",
            maxIterations: 4,
            ...(spec.tier ? { tier: spec.tier } : {}),
          }),
          {
            mode: "build",
            ...(spec.smart ? { smart: true } : {}),
            projectRoot: env.projectRoot,
            stateDir: env.stateDir,
            registry: reg,
            mcp,
            provider,
            model: "stub",
            attended: false,
            sessionId: `sess-${spec.name}`,
          },
        );
        const events = readRun(db, runId);
        const denied = events.find((e) => e.kind === "tool.denied");
        expect(denied).toBeDefined();
        const reason = String(JSON.parse(denied!.payload).reason);
        expect(reason).toContain("not approved");
        expect(reason).toContain("cannot be approved in this run");
        expect(reason).not.toContain("search with server set");
        expect(events.some((e) => e.kind === "run.paused" || e.kind === "action.held")).toBe(false);
      } finally {
        db.close();
        await mcp.close();
      }
    }
    expect(existsSync(env.marker)).toBe(false);
  });

  test("direct search in a no-ask context says the same for a server filter and the notes, while an attended search keeps the ask hint", async () => {
    const env = makeEnv();
    const mcp = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot, userPath: env.userConfig })!;
    try {
      const noAsk = { sessionId: "sess-1", projectRoot: env.projectRoot, mayStart: false, acceptClean: false };
      const filtered = await mcp.search({ server: "s" }, noAsk);
      expect(filtered).toBe('Server "s" is not approved and cannot be approved in this run.');
      const noFilter = await mcp.search({ query: "ping" }, noAsk);
      expect(noFilter).toContain("- s: not approved and cannot be approved in this run");
      expect(noFilter).not.toContain("search with server set");
      const attended = await mcp.search(
        { server: "s" },
        { sessionId: "sess-2", projectRoot: env.projectRoot, mayStart: true, acceptClean: false },
      );
      expect(attended).toBe('Server "s" needs approval: search with server set to its name.');
    } finally {
      await mcp.close();
    }
    expect(existsSync(env.marker)).toBe(false);
  });
});
