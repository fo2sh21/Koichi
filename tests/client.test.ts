import { defaultCatalog } from "../src/tools/catalog.ts";
import { describe, expect, test, afterAll } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import {
  ClientRpcError,
  connectLocal,
  connectSocket,
  connectStreams,
  requireLocalCredential,
  createSession,
  prompt,
  type DaemonClient,
} from "../src/client/index.ts";
import type { Provider } from "../src/providers/types.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const INFO = { name: "test", version: "0", kind: "human" } as const;

async function setup(factory: () => Provider): Promise<{ daemon: Daemon; root: string; stateDir: string }> {
  const base = mkdtempSync(join(tmpdir(), "lma-client-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "f.txt"), "file-bytes");
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: factory, pollMs: 25 });
  return { daemon, root, stateDir };
}

async function collectTurnEnd(client: DaemonClient, turnId: string): Promise<boolean> {
  for await (const n of client.notifications()) {
    if (n.method !== "event") continue;
    const item = (n.params as { item: { type: string; turnId?: string } }).item;
    if (item.turnId !== turnId) continue;
    if (item.type === "turn.ended") return true;
  }
  return false;
}

function fakeSilentServer(): { toClient: PassThrough; toServer: PassThrough } {
  const toClient = new PassThrough();
  const toServer = new PassThrough();
  let buf = "";
  toServer.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let idx = buf.indexOf("\n");
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) {
        const msg = JSON.parse(line) as { id?: unknown; method?: unknown };
        if (msg.method === "initialize") {
          toClient.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: 1, daemon: { version: "fake" }, capabilities: [], challenge: "c" },
            }) + "\n",
          );
        }
      }
      idx = buf.indexOf("\n");
    }
  });
  return { toClient, toServer };
}

function waitExit(child: ChildProcess): Promise<void> {
  return new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => resolve());
  });
}

describe("client", () => {
  test("socket create and prompt streams the turn through turn.ended", async () => {
    const provider = scripted([{ finalAnswer: "hello there", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
    const { daemon, root, stateDir } = await setup(() => provider);
    try {
      const client = await connectSocket(daemon.endpoint, { ...INFO }, { credential: () => requireLocalCredential(stateDir) });
      try {
        expect(client.hello["protocolVersion"]).toBe(1);
        const created = await createSession(client, { projectRoot: root, mode: "build" });
        const sessionId = created.session.sessionId;
        await client.request("sessions.subscribe", { sessionId });
        const started = await prompt(client, { sessionId, text: "say hi" });
        expect(started.disposition).toBe("started");
        expect(await collectTurnEnd(client, started.turnId as string)).toBe(true);
      } finally {
        await client.close();
      }
    } finally {
      await daemon.close();
    }
  });

  test("unknown method rejects with the protocol error code", async () => {
    const provider = scripted([]);
    const { daemon, stateDir } = await setup(() => provider);
    try {
      const client = await connectSocket(daemon.endpoint, { ...INFO }, { credential: () => requireLocalCredential(stateDir) });
      try {
        const err = await client.request("nope.unknown", {}).then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(ClientRpcError);
        expect((err as ClientRpcError).code).toBe(ERROR_CODES.method_not_found);
      } finally {
        await client.close();
      }
    } finally {
      await daemon.close();
    }
  });

  test("close rejects a pending request and ends notifications", async () => {
    const { toClient, toServer } = fakeSilentServer();
    const client = await connectStreams(toClient, toServer, { ...INFO });
    const draining = (async () => {
      for await (const _ of client.notifications()) {}
    })();
    const pending = client.request("sessions.list", {});
    pending.catch(() => {});
    await client.close();
    await expect(pending).rejects.toBeInstanceOf(ClientRpcError);
    await draining;
    expect(() => client.notifications()).toThrow();
  });

  test("streams against a spawned stdio daemon", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-client-stdio-"));
    dirs.push(base);
    const stateDir = join(base, "state");
    mkdirSync(stateDir, { recursive: true });
    const cli = join(import.meta.dir, "..", "src", "runtime", "cli.ts");
    const child = spawn(process.execPath, [cli, "serve", "--stdio", "--state-dir", stateDir], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      if (child.stderr) child.stderr.on("data", () => {});
      if (!child.stdout || !child.stdin) throw new Error("stdio pipes missing");
      const client = await connectStreams(child.stdout, child.stdin, { ...INFO }, { credential: () => requireLocalCredential(stateDir) });
      try {
        expect(client.hello["protocolVersion"]).toBe(1);
        const list = await client.request<{ sessions: unknown[] }>("sessions.list", {});
        expect(Array.isArray(list.sessions)).toBe(true);
      } finally {
        await client.close();
      }
    } finally {
      try {
        child.kill();
      } catch {}
      await waitExit(child);
    }
  });

  test("local with no daemon running throws", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-client-local-"));
    dirs.push(base);
    const stateDir = join(base, "state");
    mkdirSync(stateDir, { recursive: true });
    const err = await connectLocal({ stateDir }, { ...INFO }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ClientRpcError);
    expect((err as ClientRpcError).message).toMatch(/no daemon/i);
  });
});
