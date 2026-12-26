import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { mcpOutsideItemsForState } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const DYNAMIC_FIXTURE = resolve(import.meta.dir, "fixtures/mcp/proof-h-dynamic.mjs");
const INFO = { name: "test", version: "0", kind: "human" } as const;
const HUMAN_ADMIN = { clientId: "human-1", name: "owner", kind: "human" as const, scopes: ["admin"] };

const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function makeStateDir(): { id: string; dir: string; toolsFile: string; logFile: string; pidFile: string } {
  const id = randomUUID().replace(/-/g, "").slice(0, 12);
  const dir = join(tmpdir(), `koichi-proof-h-${id}`);
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  return {
    id,
    dir,
    toolsFile: join(dir, "tools.json"),
    logFile: join(dir, "requests.log"),
    pidFile: join(dir, "server.pid"),
  };
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function readCalls(logFile: string): Array<Record<string, unknown>> {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((msg) => msg["method"] === "tools/call");
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isAlive(pid);
}

async function waitForEvent(
  feed: AsyncIterator<{ method: string; params: unknown }>,
  sessionId: string,
  pred: (item: Record<string, unknown>) => boolean,
  label = "event",
): Promise<Record<string, unknown>> {
  const seen: string[] = [];
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const nextPromise = feed.next();
    const timer = new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error(`timed out waiting for ${label}; seen=[${seen.join(",")}]`)), Math.max(50, deadline - Date.now())),
    );
    const { value, done } = await Promise.race([nextPromise, timer]);
    if (done) throw new Error(`event stream ended early waiting for ${label}; seen=[${seen.join(",")}]`);
    if (value.method !== "event") continue;
    const p = value.params as { sessionId?: string; item?: Record<string, unknown> };
    if (p.sessionId === sessionId && p.item) {
      seen.push(String(p.item["type"]));
      if (pred(p.item)) return p.item;
    }
  }
  throw new Error(`timed out waiting for ${label}; seen=[${seen.join(",")}]`);
}

function sequenceProvider(steps: Array<{ name: string; args: Record<string, unknown> }>): Provider {
  let i = 0;
  return {
    id: "fake",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    send(req) {
      if (req.toolNames.length === 0) {
        async function* check(): AsyncIterable<StreamEvent> {
          yield { type: "text", delta: JSON.stringify({ tools: [] }) };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "stop" };
        }
        return check();
      }
      const call = steps[i++];
      async function* stream(): AsyncIterable<StreamEvent> {
        if (call) {
          yield { type: "tool_call", index: 0, id: `tc-${i}`, name: call.name, args: call.args };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        yield { type: "text", delta: "done" };
        yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
        yield { type: "finish", reason: "stop" };
      }
      return stream();
    },
  };
}

function callServer(server: string, msg: string): Array<{ name: string; args: Record<string, unknown> }> {
  return [
    { name: "mcp_search", args: { server } },
    { name: "mcp_call", args: { tool: `${server}__echo`, arguments: { text: msg } } },
  ];
}

afterEach(() => {
  if (prevUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfig;
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

const ECHO_TOOL = [
  {
    name: "echo",
    description: "echo text",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
];

describe("proof item 2: one changed letter turns only that server off until approved", () => {
  for (const kind of ["command", "args", "env", "local-file"] as const) {
    test(`changing one character in ${kind} turns alpha off until re-approved while beta works`, async () => {
      const root = tempDir(`koichi-h2-${kind}-`);
      const stateDir = join(root, "state");
      const projectRoot = join(root, "project");
      const userPath = join(root, "config.json");
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(projectRoot, { recursive: true });
      process.env[USER_CONFIG_ENV] = userPath;

      const alphaState = makeStateDir();
      const alphaState2 = makeStateDir();
      const betaState = makeStateDir();
      writeJson(alphaState.toolsFile, ECHO_TOOL);
      writeJson(alphaState2.toolsFile, ECHO_TOOL);
      writeJson(betaState.toolsFile, ECHO_TOOL);

      const dynamicSource = readFileSync(DYNAMIC_FIXTURE, "utf8");
      const alphaScriptA = join(projectRoot, "alpha-a.mjs");
      const alphaScriptB = join(projectRoot, "alpha-b.mjs");
      writeFileSync(alphaScriptA, `${dynamicSource}\n// v1\n`);
      writeFileSync(alphaScriptB, `${dynamicSource}\n// v1\n`);

      const alphaBase =
        kind === "command" || kind === "local-file"
          ? {
              command: "./alpha-a.mjs",
              args: ["--state-id", alphaState.id],
              env: { DEMO_TAG: "tag-a" },
            }
          : {
              command: process.execPath,
              args: [DYNAMIC_FIXTURE, "--state-id", alphaState.id, "--tag", "msg-a"],
              env: { DEMO_TAG: "tag-a" },
            };

      const betaDef = {
        command: process.execPath,
        args: [DYNAMIC_FIXTURE, "--state-id", betaState.id],
      };

      const writeConfig = (alphaDef: Record<string, unknown>) => {
        if (kind === "command" || kind === "local-file") {
          writeJson(userPath, { mcp: { servers: { beta: betaDef } } });
          writeJson(join(projectRoot, ".koichi", "config.json"), { mcp: { servers: { alpha: alphaDef } } });
        } else {
          writeJson(userPath, { mcp: { servers: { alpha: alphaDef, beta: betaDef } } });
        }
      };

      writeConfig(alphaBase);

      const approvals = new OutsideApprovals(stateDir);
      for (const item of mcpOutsideItemsForState(stateDir, projectRoot)) {
        approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);
      }

      const providers = [
        sequenceProvider(callServer("alpha", "before-a")),
        sequenceProvider(callServer("beta", "before-b")),
        sequenceProvider(callServer("alpha", "blocked-a")),
        sequenceProvider(callServer("beta", "still-works-b")),
        sequenceProvider(callServer("alpha", "after-reapprove-a")),
      ];
      let pIdx = 0;

      const db = openLog(join(stateDir, "harness.db"));
      const daemon = await startDaemon({
        catalog: defaultCatalog(),
        stateDir,
        db,
        pollMs: 10,
        requireAuth: true,
        providerFactory: () => providers[Math.min(pIdx++, providers.length - 1)]!,
      });
      let client: DaemonClient | undefined;
      try {
        client = await connectLocal({ stateDir }, INFO);
        const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
          projectRoot,
          mode: "build",
          attended: true,
        });
        const sid = session.sessionId;
        await client.request("sessions.subscribe", { sessionId: sid });
        const feed = client.notifications()[Symbol.asyncIterator]();

        const runTurnApproveCalls = async (text: string) => {
          await client!.request("prompt", { sessionId: sid, text });
          for (;;) {
            const ev = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened" || i["type"] === "turn.ended", text);
            if (ev["type"] === "turn.ended") return;
            await client!.request("approvals.respond", {
              sessionId: sid,
              askId: String(ev["askId"]),
              argHash: String(ev["argHash"]),
              decision: "once",
            });
          }
        };

        await runTurnApproveCalls("call alpha before");
        await runTurnApproveCalls("call beta before");
        const alphaPid1 = Number(readFileSync(alphaState.pidFile, "utf8").trim());
        const betaPid1 = Number(readFileSync(betaState.pidFile, "utf8").trim());
        expect(isAlive(alphaPid1)).toBe(true);
        expect(isAlive(betaPid1)).toBe(true);
        expect(readCalls(alphaState.logFile)).toHaveLength(1);
        expect(readCalls(betaState.logFile)).toHaveLength(1);

        if (kind === "command") {
          writeConfig({ ...alphaBase, command: "./alpha-b.mjs", args: ["--state-id", alphaState2.id] });
        } else if (kind === "args") {
          writeConfig({
            ...alphaBase,
            args: [DYNAMIC_FIXTURE, "--state-id", alphaState2.id, "--tag", "msg-b"],
          });
        } else if (kind === "env") {
          writeConfig({
            ...alphaBase,
            args: [DYNAMIC_FIXTURE, "--state-id", alphaState2.id, "--tag", "msg-a"],
            env: { DEMO_TAG: "tag-b" },
          });
        } else {
          writeFileSync(alphaScriptA, `${dynamicSource}\n// v2\n`);
        }

        // Turn 3: alpha must ask for server approval again and must not spawn a new process or log a call.
        await client.request("prompt", { sessionId: sid, text: "call alpha after change" });
        const changedAsk = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened", "alpha changed ask");
        expect(String(changedAsk["title"])).toContain("mcp-server alpha");
        expect(String(changedAsk["title"])).toContain("changed");
        if (kind !== "local-file") {
          expect(existsSync(alphaState2.pidFile)).toBe(false);
          expect(await waitDead(alphaPid1)).toBe(true);
        }
        expect(readCalls(alphaState.logFile)).toHaveLength(1);

        // Deny alpha for now.
        await client.request("approvals.respond", {
          sessionId: sid,
          askId: String(changedAsk["askId"]),
          argHash: String(changedAsk["argHash"]),
          decision: "deny",
        });
        await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended", "alpha deny end");
        expect(readCalls(alphaState.logFile)).toHaveLength(1);

        // Turn 4: beta keeps working without any server card.
        await runTurnApproveCalls("call beta after alpha changed");
        expect(isAlive(betaPid1)).toBe(true);
        expect(readCalls(betaState.logFile)).toHaveLength(2);

        // Turn 5 (fresh session): re-approve alpha (server card, then call card), and alpha works again.
        const sid2 = (await client.request<{ session: { sessionId: string } }>("sessions.create", {
          projectRoot,
          mode: "build",
          attended: true,
        })).session.sessionId;
        await client.request("sessions.subscribe", { sessionId: sid2 });
        await client.request("prompt", { sessionId: sid2, text: "reapprove alpha" });
        const serverAsk = await waitForEvent(feed, sid2, (i) => i["type"] === "ask.opened", "reapprove server ask");
        expect(String(serverAsk["title"])).toContain("mcp-server alpha");
        await client.request("approvals.respond", {
          sessionId: sid2,
          askId: String(serverAsk["askId"]),
          argHash: String(serverAsk["argHash"]),
          decision: "once",
        });
        const callAsk = await waitForEvent(feed, sid2, (i) => i["type"] === "ask.opened", "reapprove call ask");
        expect(callAsk["tool"]).toBe("alpha__echo");
        await client.request("approvals.respond", {
          sessionId: sid2,
          askId: String(callAsk["askId"]),
          argHash: String(callAsk["argHash"]),
          decision: "once",
        });
        const end5 = await waitForEvent(feed, sid2, (i) => i["type"] === "turn.ended", "reapprove end");
        expect(end5["status"]).toBe("succeeded");
        const activeAlphaLog = kind === "local-file" ? alphaState.logFile : alphaState2.logFile;
        expect(readCalls(activeAlphaLog)).toHaveLength(kind === "local-file" ? 2 : 1);
      } finally {
        await client?.close().catch(() => undefined);
        await daemon.close();
        db.close();
      }
    }, 20000);
  }

  test.failing("stops old warm server process immediately when its local program file changes on disk", async () => {
    const root = tempDir("koichi-h2-local-kill-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    const alphaState = makeStateDir();
    writeJson(alphaState.toolsFile, ECHO_TOOL);
    const dynamicSource = readFileSync(DYNAMIC_FIXTURE, "utf8");
    const alphaScript = join(projectRoot, "alpha-a.mjs");
    writeFileSync(alphaScript, `${dynamicSource}\n// v1\n`);
    writeJson(join(projectRoot, ".koichi", "config.json"), {
      mcp: { servers: { alpha: { command: "./alpha-a.mjs", args: ["--state-id", alphaState.id] } } },
    });

    const approvals = new OutsideApprovals(stateDir);
    const item = mcpOutsideItemsForState(stateDir, projectRoot)[0]!;
    approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);

    const providers = [
      sequenceProvider(callServer("alpha", "before")),
      sequenceProvider(callServer("alpha", "after-file-edit")),
    ];
    let pIdx = 0;

    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      requireAuth: true,
      providerFactory: () => providers[Math.min(pIdx++, providers.length - 1)]!,
    });
    let client: DaemonClient | undefined;
    try {
      client = await connectLocal({ stateDir }, INFO);
      const sid = (await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "build",
        attended: true,
      })).session.sessionId;
      await client.request("sessions.subscribe", { sessionId: sid });
      const feed = client.notifications()[Symbol.asyncIterator]();

      await client.request("prompt", { sessionId: sid, text: "first" });
      const ask1 = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened", "first call ask");
      await client.request("approvals.respond", {
        sessionId: sid,
        askId: String(ask1["askId"]),
        argHash: String(ask1["argHash"]),
        decision: "once",
      });
      await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended", "first end");
      const alphaPid = Number(readFileSync(alphaState.pidFile, "utf8").trim());
      expect(isAlive(alphaPid)).toBe(true);

      writeFileSync(alphaScript, `${dynamicSource}\n// v2\n`);
      await client.request("prompt", { sessionId: sid, text: "second" });
      await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened", "changed ask");
      expect(await waitDead(alphaPid, 2500)).toBe(true);
    } finally {
      await client?.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  }, 15000);
});
