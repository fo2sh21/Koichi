import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { NO_KEYCHAIN_MESSAGE } from "../src/mcp/login/index.ts";
import { createMcpSet } from "../src/mcp/service.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import { startFakeHttpMcp } from "./mcp-http-fixture.ts";

const HUMAN: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const bunGlobal = (globalThis as unknown as { Bun: { secrets?: unknown } }).Bun;
const realSecrets = bunGlobal.secrets;
const closers: Array<() => unknown> = [];

beforeEach(() => {
  const broken = async () => {
    throw new Error("no secret service");
  };
  bunGlobal.secrets = { get: broken, set: broken, delete: broken };
});

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  bunGlobal.secrets = realSecrets;
});

async function searchServer(skipAuth: boolean) {
  const env = await startFakeHttpMcp({ skipAuth });
  closers.push(() => env.close());
  const root = realpathSync(mkdtempSync(join(tmpdir(), "koichi-no-keychain-")));
  closers.push(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const projectRoot = join(root, "project");
  const approvals = new OutsideApprovals(stateDir);
  const launcher = new OutsideLauncher({ stateDir, approvals });
  closers.push(() => launcher.close());
  const item = outsideItem("mcp-server", "web", { url: env.mcpUrl }, { layer: "user", definedIn: "config.json" });
  approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN);
  const mcp = createMcpSet({
    config: { servers: [{ item }], showInFull: [], errors: [] },
    stateDir,
    projectRoot,
    approvals,
    launcher,
    store: openDefinitionStore(stateDir),
    allowed: openAllowedTools(stateDir),
  });
  closers.push(() => mcp.close());
  const ctx = { sessionId: "s1", projectRoot, mayStart: true, acceptClean: false };
  const out = await mcp.search({ server: "web" }, ctx).catch((err: unknown) => String(err));
  return { out, requests: env.mcpRequests };
}

test("a server that needs no login works when the system keychain does not", async () => {
  const { out, requests } = await searchServer(true);
  expect(requests).toBeGreaterThan(0);
  expect(out).toContain("web__");
});

test("a server that needs a login still reports the missing keychain", async () => {
  const { out, requests } = await searchServer(false);
  expect(requests).toBeGreaterThan(0);
  expect(out).toContain(NO_KEYCHAIN_MESSAGE);
});
