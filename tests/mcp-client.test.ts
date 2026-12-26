import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive } from "../src/core/state-dir.ts";
import {
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  openMcpClient,
  type OpenMcpClientLimits,
} from "../src/mcp/client.ts";
import { McpConnectionLost, McpServerError, type McpProtocol } from "../src/mcp/types.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

setDefaultTimeout(30_000);

const FIXTURE = join(import.meta.dir, "fixtures", "mcp", "server.mjs");
const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };

let base: string;
let project: string;
let stateDir: string;
let approvals: OutsideApprovals;
let launcher: OutsideLauncher;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-client-")));
});
beforeEach(() => {
  const dir = mkdtempSync(join(base, "t-"));
  project = join(dir, "project");
  stateDir = join(dir, "state");
  mkdirSync(project);
  mkdirSync(stateDir);
  copyFileSync(FIXTURE, join(project, "server.mjs"));
  approvals = new OutsideApprovals(stateDir);
  launcher = new OutsideLauncher({ stateDir, approvals, recheckMs: 50 });
});
afterEach(async () => {
  await launcher.close();
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function serverItem(args: string[] = [], name = "srv") {
  return outsideItem(
    "mcp-server",
    name,
    { command: "node", args: ["./server.mjs", ...args] },
    { layer: "project", definedIn: ".koichi/config.json", projectRoot: project },
  );
}

function approve(item: ReturnType<typeof serverItem>): void {
  approvals.approve(item, inspectItem(item, { projectRoot: project }), person);
}

async function openFixture(
  args: string[] = [],
  opts: { name?: string; protocolHint?: McpProtocol; signal?: AbortSignal; limits?: OpenMcpClientLimits } = {},
) {
  const item = serverItem(args, opts.name ?? "srv");
  approve(item);
  return openMcpClient({
    launcher,
    item,
    sessionId: "s1",
    projectRoot: project,
    protocolHint: opts.protocolHint,
    signal: opts.signal,
    limits: opts.limits,
  });
}

function failure(promise: Promise<unknown>): Promise<Error | undefined> {
  return promise.then(
    () => undefined,
    (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
  );
}

function readLog(path: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function readPids(path: string): number[] {
  try {
    return readFileSync(path, "utf8")
      .split(/\s+/)
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

async function gone(pid: number, maxWaitMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await Bun.sleep(40);
  }
  return !isPidAlive(pid);
}

async function waitForFile(path: string, maxWaitMs = 5_000): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      if (readFileSync(path, "utf8").trim().length > 0) return;
    } catch {}
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

describe("protocol negotiation and startup", () => {
  test("negotiates 2026-07-28 in place and sends client name koichi with no capabilities", async () => {
    const log = join(project, "modern.jsonl");
    const c = await openFixture(["--mode", "both", "--log", log]);
    expect(c.protocol).toBe("2026-07-28");
    const entries = readLog(log);
    expect(entries.some((e) => e["method"] === "server/discover")).toBe(true);
    expect(entries.some((e) => e["method"] === "initialize")).toBe(false);
    const discover = entries.find((e) => e["method"] === "server/discover")!;
    const meta = (discover["params"] as Record<string, unknown>)["_meta"] as Record<string, unknown>;
    const info = meta["io.modelcontextprotocol/clientInfo"] as { name: string; version: string };
    expect(info.name).toBe("koichi");
    expect(typeof info.version).toBe("string");
    expect(meta["io.modelcontextprotocol/clientCapabilities"]).toEqual({});
    await c.close();
  });

  test("falls back to legacy when server rejects server/discover", async () => {
    const log = join(project, "legacy.jsonl");
    const c = await openFixture(["--mode", "legacy-only", "--log", log]);
    expect(c.protocol).toBe("legacy");
    const entries = readLog(log);
    expect(entries.some((e) => e["method"] === "server/discover")).toBe(true);
    const init = entries.find((e) => e["method"] === "initialize")!;
    const params = init["params"] as { clientInfo: { name: string; version: string }; capabilities: Record<string, unknown> };
    expect(params.clientInfo.name).toBe("koichi");
    expect(params.capabilities).toEqual({});
    await c.close();
  });

  test("protocolHint legacy skips server/discover", async () => {
    const log = join(project, "hint.jsonl");
    const c = await openFixture(["--mode", "both", "--log", log], { protocolHint: "legacy" });
    expect(c.protocol).toBe("legacy");
    const entries = readLog(log);
    expect(entries.some((e) => e["method"] === "server/discover")).toBe(false);
    expect(entries.some((e) => e["method"] === "initialize")).toBe(true);
    await c.close();
  });

  test("falls back to legacy when server ignores server/discover using only handshakeTimeoutMs", async () => {
    expect(DEFAULT_HANDSHAKE_TIMEOUT_MS).toBe(30_000);
    expect(DEFAULT_PROBE_TIMEOUT_MS).toBe(8_000);
    const c = await openFixture(["--mode", "ignore-discover"], {
      limits: { handshakeTimeoutMs: 1_000 },
    });
    expect(c.protocol).toBe("legacy");
    await c.close();
  });

  test("stops the whole process tree on handshake timeout", async () => {
    const pidFile = join(project, "parent.pid");
    const childPidFile = join(project, "child.pid");
    const item = serverItem([
      "--mode", "never-answer",
      "--spawn-child",
      "--pid-file", pidFile,
      "--child-pid-file", childPidFile,
    ]);
    approve(item);
    const err = await failure(
      openMcpClient({
        launcher,
        item,
        sessionId: "s1",
        projectRoot: project,
        limits: { probeTimeoutMs: 200, handshakeTimeoutMs: 450 },
      }),
    );
    expect(err).toBeInstanceOf(McpServerError);
    for (const pid of [...readPids(pidFile), ...readPids(childPidFile)]) {
      expect(await gone(pid)).toBe(true);
    }
  });
});

describe("list()", () => {
  test("paginates tools, resources, and templates and drops unknown fields and invalid/colliding tools", async () => {
    const bigSchema = { type: "object", description: "x".repeat(101 * 1024) };
    const toolsFile = join(project, "tools.json");
    writeFileSync(
      toolsFile,
      JSON.stringify({
        pageSize: 2,
        instructions: "g".repeat(25_000),
        tools: [
          {
            name: "good_one",
            description: "d".repeat(5_000),
            inputSchema: { type: "object", properties: { a: { type: "string" } } },
            extraField: "drop-me",
            annotations: {
              title: "Good",
              readOnlyHint: true,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: false,
              unknownHint: "drop-me",
            },
          },
          { name: "bad name!", description: "x", inputSchema: { type: "object" } },
          { name: "x".repeat(70), description: "x", inputSchema: { type: "object" } },
          { name: "CaseClash", description: "first", inputSchema: { type: "object" } },
          { name: "caseclash", description: "second", inputSchema: { type: "object" } },
          { name: "huge_schema", description: "big", inputSchema: bigSchema },
          { name: "good_two", description: "ok", inputSchema: { type: "object" } },
        ],
        resources: [
          { uri: "fixture://r1", name: "r1", description: "res1", mimeType: "text/plain", extra: 1 },
          { uri: "fixture://r2", name: "r2", description: "res2" },
        ],
        resourceTemplates: [
          { uriTemplate: "fixture://t/{id}", name: "tmpl", description: "t1", mimeType: "text/plain", extra: 2 },
        ],
      }),
    );

    const c = await openFixture(["--tools-file", toolsFile], { name: "srv" });
    const listing = await c.list();
    expect(listing.guide?.length).toBe(20_000);
    expect(listing.tools.map((t) => t.name)).toEqual(["good_one", "good_two"]);
    const first = listing.tools[0]!;
    expect(first.description.length).toBe(4_000);
    expect(Object.keys(first).sort()).toEqual(["description", "hints", "inputSchema", "name"]);
    expect(first.hints).toEqual({
      title: "Good",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(listing.skipped.map((s) => s.name).sort()).toEqual([
      "CaseClash",
      "bad name!",
      "caseclash",
      "huge_schema",
      "x".repeat(70),
    ]);
    expect(listing.resources).toEqual([
      { uri: "fixture://r1", name: "r1", description: "res1", mimeType: "text/plain" },
      { uri: "fixture://r2", name: "r2", description: "res2" },
      { uri: "fixture://t/{id}", name: "tmpl", description: "t1", mimeType: "text/plain", template: true },
    ]);
    await c.close();
  });

  test("stops on repeated cursor", async () => {
    const log = join(project, "cursor.jsonl");
    const c = await openFixture(["--repeat-cursor", "--log", log]);
    const list = await c.list();
    expect(list.tools.length).toBeGreaterThanOrEqual(1);
    const toolListCalls = readLog(log).filter((e) => e["method"] === "tools/list");
    expect(toolListCalls.length).toBe(2);
    await c.close();
  });

  test("stops at 50 pages when cursors never terminate", async () => {
    const log = join(project, "inf.jsonl");
    const c = await openFixture(["--infinite-pages", "--log", log], {
      limits: { maxPages: 50, maxTools: 500, maxResources: 500 },
    });
    const list = await c.list();
    expect(list.tools.length).toBe(50);
    expect(readLog(log).filter((e) => e["method"] === "tools/list").length).toBe(50);
    await c.close();
  });

  test("caps tools and resources at 500 each", async () => {
    const toolsFile = join(project, "many.json");
    writeFileSync(
      toolsFile,
      JSON.stringify({
        tools: Array.from({ length: 550 }, (_, i) => ({
          name: `t_${i}`,
          description: "ok",
          inputSchema: { type: "object" },
        })),
        resources: Array.from({ length: 550 }, (_, i) => ({
          uri: `fixture://r/${i}`,
          name: `r_${i}`,
        })),
      }),
    );
    const c = await openFixture(["--tools-file", toolsFile]);
    const list = await c.list();
    expect(list.tools.length).toBe(500);
    expect(list.resources.length).toBe(500);
    await c.close();
  });

  test("cuts resource name at 200 and mimeType at 100 and skips URIs over 2000", async () => {
    const okUri = `fixture://${"u".repeat(2_000 - "fixture://".length)}`;
    const badUri = `fixture://${"u".repeat(2_001 - "fixture://".length)}`;
    const toolsFile = join(project, "res-bounds.json");
    writeFileSync(
      toolsFile,
      JSON.stringify({
        tools: [],
        resources: [
          { uri: okUri, name: "n".repeat(250), mimeType: "m".repeat(150) },
          { uri: badUri, name: "too-long-uri" },
        ],
        resourceTemplates: [
          { uriTemplate: okUri, name: "t".repeat(250), mimeType: "x".repeat(150) },
          { uriTemplate: badUri, name: "too-long-template" },
        ],
      }),
    );
    const c = await openFixture(["--tools-file", toolsFile]);
    const list = await c.list();
    expect(list.resources).toEqual([
      { uri: okUri, name: "n".repeat(200), mimeType: "m".repeat(100) },
      { uri: okUri, name: "t".repeat(200), mimeType: "x".repeat(100), template: true },
    ]);
    await c.close();
  });

  test("returns empty lists when server lacks tools or resources", async () => {
    const c = await openFixture(["--no-tools", "--no-resources"]);
    const listing = await c.list();
    expect(listing.tools).toEqual([]);
    expect(listing.resources).toEqual([]);
    await c.close();
  });

  test("re-reading tools file between starts reflects changed tool lists", async () => {
    const toolsFile = join(project, "changing.json");
    writeFileSync(toolsFile, JSON.stringify([{ name: "v1", description: "first", inputSchema: { type: "object" } }]));
    const c1 = await openFixture(["--tools-file", toolsFile]);
    expect((await c1.list()).tools.map((t) => t.name)).toEqual(["v1"]);
    await c1.close();

    writeFileSync(toolsFile, JSON.stringify([{ name: "v2", description: "second", inputSchema: { type: "object" } }]));
    const c2 = await openFixture(["--tools-file", toolsFile]);
    expect((await c2.list()).tools.map((t) => t.name)).toEqual(["v2"]);
    await c2.close();
  });
});

describe("call() and readResource()", () => {
  test("calls tools and formats rich/structured/error results", async () => {
    const log = join(project, "calls.jsonl");
    const c = await openFixture(["--log", log]);
    const echo = await c.call("echo", { text: "hi" });
    expect(echo.isError).toBe(false);
    expect(echo.text).toContain('"text":"hi"');

    const big = await c.call("echo", { text: "a".repeat(9 * 1024 * 1024) });
    expect(big.isError).toBe(false);
    expect(big.text.length).toBeGreaterThan(9 * 1024 * 1024);

    const rich = await c.call("echo", { behavior: "rich" });
    expect(rich.text).toContain("first part");
    expect(rich.text).toContain("[image: image/png");
    expect(rich.text).toContain("[audio: audio/wav");
    expect(rich.text).toContain("[resource link:");
    expect(rich.text).toContain("[embedded resource:");
    expect(rich.text).not.toContain("ignored");

    const structured = await c.call("echo", { behavior: "structured" });
    expect(structured.text).toBe('{"ok":true,"count":3}');

    const isErr = await c.call("echo", { behavior: "is-error", text: "nope" });
    expect(isErr).toEqual({ text: "nope", isError: true });

    const res = await c.readResource("fixture://readme");
    expect(res).toEqual({ text: "content of fixture://readme", isError: false });
    const entries = readLog(log);
    expect(entries.filter((e) => e["method"] === "tools/call").length).toBe(5);
    expect(entries.filter((e) => e["method"] === "resources/read").length).toBe(1);
    await c.close();
  });

  test("does not retry on HEADER_MISMATCH (-32020) and cuts server error at 2000 chars", async () => {
    const log = join(project, "noretry.jsonl");
    const c = await openFixture(["--log", log]);
    const err1 = await failure(c.call("echo", { behavior: "header-mismatch" }));
    expect(err1).toBeInstanceOf(McpServerError);
    expect(readLog(log).filter((e) => e["method"] === "tools/call").length).toBe(1);

    const err2 = await failure(c.call("echo", { behavior: "rpc-error", message: "e".repeat(3_000) }));
    expect(err2).toBeInstanceOf(McpServerError);
    expect(err2!.message.length).toBe(2_000);
    expect(readLog(log).filter((e) => e["method"] === "tools/call").length).toBe(2);
    await c.close();
  });

  test("server death mid-call sends one request, closes client, and throws McpConnectionLost", async () => {
    const log = join(project, "die.jsonl");
    const cDie = await openFixture(["--call-behavior", "die", "--log", log]);
    expect(await failure(cDie.call("echo", {}))).toBeInstanceOf(McpConnectionLost);
    expect(cDie.closed).toBe(true);
    expect(readLog(log).filter((e) => e["method"] === "tools/call").length).toBe(1);
    await cDie.close();
  });

  test("no-news timeout stops the whole server tree and sends only one request", async () => {
    const log = join(project, "nonews.jsonl");
    const pidFile = join(project, "spawn-hang-parent.pid");
    const childPidFile = join(project, "spawn-hang-child.pid");
    const cHang = await openFixture(
      ["--log", log, "--pid-file", pidFile, "--child-pid-file", childPidFile, "--call-behavior", "spawn-and-hang"],
      { limits: { noNewsTimeoutMs: 250, callTimeoutMs: 2_000 } },
    );
    const hangErr = await failure(cHang.call("echo", {}));
    expect(hangErr).toBeInstanceOf(McpConnectionLost);
    expect(cHang.closed).toBe(true);
    await waitForFile(childPidFile);
    for (const pid of [...readPids(pidFile), ...readPids(childPidFile)]) {
      expect(await gone(pid)).toBe(true);
    }
    expect(readLog(log).filter((e) => e["method"] === "tools/call").length).toBe(1);
  });

  test("caller abort after write throws McpConnectionLost, sends one request, and keeps server running", async () => {
    const log = join(project, "abort.jsonl");
    const cAbort = await openFixture(["--log", log]);
    const ac = new AbortController();
    const p = failure(cAbort.call("echo", { delayMs: 500 }, ac.signal));
    await Bun.sleep(50);
    ac.abort();
    expect(await p).toBeInstanceOf(McpConnectionLost);
    expect(cAbort.closed).toBe(false);
    expect(readLog(log).filter((e) => e["method"] === "tools/call").length).toBe(1);
    await Bun.sleep(550);
    const followUp = await cAbort.call("echo", { text: "after-late" });
    expect(followUp.text).toContain("after-late");
    expect(readLog(log).filter((e) => e["method"] === "tools/call").length).toBe(2);
    await cAbort.close();
  });

  test("throws McpServerError when abort signal fires before request is written", async () => {
    const log = join(project, "preabort.jsonl");
    const c = await openFixture(["--log", log]);
    const ac = new AbortController();
    ac.abort();
    expect(await failure(c.call("echo", {}, ac.signal))).toBeInstanceOf(McpServerError);
    expect(readLog(log).filter((e) => e["method"] === "tools/call").length).toBe(0);
    await c.close();
  });

  test("progress notifications reset no-news timer while overall limit stops the whole tree", async () => {
    const logOk = join(project, "progress-ok.jsonl");
    const c = await openFixture(["--log", logOk], {
      limits: { noNewsTimeoutMs: 200, callTimeoutMs: 2_000 },
    });
    const ok = await c.call("echo", { progressCount: 4, progressIntervalMs: 80, delayMs: 50 });
    expect(ok.isError).toBe(false);
    expect(readLog(logOk).filter((e) => e["method"] === "tools/call").length).toBe(1);
    await c.close();

    const logCap = join(project, "progress-cap.jsonl");
    const pidFile = join(project, "cap-parent.pid");
    const childPidFile = join(project, "cap-child.pid");
    const cCap = await openFixture(
      ["--log", logCap, "--spawn-child", "--pid-file", pidFile, "--child-pid-file", childPidFile],
      { limits: { noNewsTimeoutMs: 500, callTimeoutMs: 220 } },
    );
    await waitForFile(childPidFile);
    const err = await failure(cCap.call("echo", { progressCount: 10, progressIntervalMs: 60 }));
    expect(err).toBeInstanceOf(McpConnectionLost);
    expect(cCap.closed).toBe(true);
    for (const pid of [...readPids(pidFile), ...readPids(childPidFile)]) {
      expect(await gone(pid)).toBe(true);
    }
    expect(readLog(logCap).filter((e) => e["method"] === "tools/call").length).toBe(1);
  });

  test("refuses input_required in 2026-07-28 mode without retrying", async () => {
    const log = join(project, "input-modern.jsonl");
    const c = await openFixture(["--mode", "both", "--log", log]);
    expect(c.protocol).toBe("2026-07-28");
    for (const behavior of ["input-required", "ask-elicitation", "ask-sampling", "ask-roots"]) {
      const err = await failure(c.call("echo", { behavior }));
      expect(err).toBeInstanceOf(McpConnectionLost);
      expect(err!.message).toBe("the server asked for more input after the call was sent");
    }
    expect(readLog(log).filter((e) => e["method"] === "tools/call").length).toBe(4);
    await c.close();
  });

  test("refuses legacy elicitation, sampling, and roots requests mid-call", async () => {
    const log = join(project, "input-legacy.jsonl");
    const c = await openFixture(["--mode", "legacy-only", "--log", log]);
    expect(c.protocol).toBe("legacy");
    for (const behavior of ["ask-elicitation", "ask-sampling", "ask-roots"]) {
      const err = await failure(c.call("echo", { behavior }));
      expect(err).toBeInstanceOf(McpConnectionLost);
      expect(err!.message).toBe("the server asked for more input after the call was sent");
    }
    const deadline = Date.now() + 2_000;
    let entries = readLog(log);
    while (Date.now() < deadline && entries.filter((e) => e["error"] !== undefined).length < 3) {
      await Bun.sleep(20);
      entries = readLog(log);
    }
    const errorReplies = entries.filter((e) => e["error"] !== undefined);
    expect(errorReplies.length).toBeGreaterThanOrEqual(3);
    expect(entries.filter((e) => e["method"] === "tools/call").length).toBe(3);
    await c.close();
  });
});
