import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import http from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckedFetch } from "../src/net/checked-fetch.ts";
import { loadMcpConfigForProject, openMcpSetForProject } from "../src/runtime/mcp-home.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { startFakeHttpMcp } from "./mcp-http-fixture.ts";

setDefaultTimeout(20_000);

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(url: string, name = "api") {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-http-refused-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userConfig = join(base, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(userConfig, JSON.stringify({ mcp: { servers: { [name]: { url } } } }), "utf8");
  const entry = loadMcpConfigForProject(stateDir, projectRoot, { userPath: userConfig }).servers[0]!;
  new OutsideApprovals(stateDir).approve(entry.item, inspectItem(entry.item, { projectRoot }), {
    clientId: "tester",
    name: "Tester",
    kind: "human",
    scopes: ["admin"],
  });
  return { stateDir, projectRoot, userConfig };
}

const ctx = (projectRoot: string) => ({ sessionId: "s1", projectRoot, mayStart: true, acceptClean: false });

function failure(p: Promise<unknown>): Promise<Error> {
  return p.then(
    () => new Error("expected a refusal"),
    (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
  );
}

describe("a refused MCP address is one plain sentence with the host only", () => {
  test("private network address names only the host", async () => {
    const marker = "private-marker-8899";
    const env = setup(`https://private.example/mcp?key=${marker}&path=secret`);
    const blockedFetch = (): ReturnType<typeof createCheckedFetch> =>
      createCheckedFetch({
        allowLoopback: false,
        lookup: async () => [{ address: "10.1.2.3", family: 4 }],
      });
    const mcp = openMcpSetForProject({
      stateDir: env.stateDir,
      projectRoot: env.projectRoot,
      userPath: env.userConfig,
      keychain: null,
      fetchFor: blockedFetch,
    })!;
    try {
      const out = await mcp.search({ server: "api" }, ctx(env.projectRoot));
      expect(out).toBe('Could not list server "api": Blocked address for private.example.');
      expect(out).not.toContain(marker);
      expect(out).not.toContain("/mcp");
    } finally {
      await mcp.close();
    }
  });

  test("redirect to another host names only the target host on search and call", async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(302, { location: "https://other.example/steal/path?marker=redirect-marker-7766" });
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }));
    const port = (server.address() as { port: number }).port;
    const env = setup(`http://127.0.0.1:${port}/mcp`);
    const mcp = openMcpSetForProject({
      stateDir: env.stateDir,
      projectRoot: env.projectRoot,
      userPath: env.userConfig,
      keychain: null,
    })!;
    try {
      const out = await mcp.search({ server: "api" }, ctx(env.projectRoot));
      expect(out).toBe('Could not list server "api": Redirect refused for other.example.');
      expect(out).not.toContain("redirect-marker-7766");
      expect(out).not.toContain("/steal");
    } finally {
      await mcp.close();
    }

    const env2 = await startFakeHttpMcp({ skipAuth: true, redirectCallTo: "https://other.example/steal/call?marker=call-marker-5544" });
    closers.push(() => env2.close());
    const s2 = setup(env2.mcpUrl);
    const mcp2 = openMcpSetForProject({
      stateDir: s2.stateDir,
      projectRoot: s2.projectRoot,
      userPath: s2.userConfig,
      keychain: null,
    })!;
    try {
      const found = await mcp2.search({ server: "api" }, ctx(s2.projectRoot));
      expect(found).toContain("api__ping");
      const err = await failure(Promise.resolve(mcp2.lookup("api__ping")!.run({ msg: "x" }, {
        projectRoot: s2.projectRoot,
        mcp: mcp2,
        mcpCall: ctx(s2.projectRoot),
      })));
      expect(err.message).toBe("Redirect refused for other.example.");
      expect(err.message).not.toContain("call-marker-5544");
      expect(err.message).not.toContain("/steal");
    } finally {
      await mcp2.close();
    }
  });
});
