import { afterAll, describe, expect, test } from "bun:test";
import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { openLog } from "../src/core/event-log.ts";
import { loadProgramCredential } from "../src/daemon/auth/program-credential.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { runConnectCommand } from "../src/runtime/connect-cmd.ts";
import { connectDaemon } from "../src/runtime/daemon-connect.ts";
import { DaemonConnection } from "../src/runtime/mcp-serve/daemon.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { scripted } from "./scripted-provider.ts";

const roots: string[] = [];
const savedKeyDir = process.env.KOICHI_KEY_DIR;
afterAll(() => {
  if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = savedKeyDir;
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const INFO = { name: "test-serve", version: "0", kind: "agent" } as const;

async function errorOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected rejection");
}

function scratch(): string {
  const base = mkdtempSync(join(tmpdir(), "lma-mcp-serve-conn-"));
  roots.push(base);
  return base;
}

describe("mcp-serve daemon connection", () => {
  test("connectDaemon with a credential does not start a daemon by default", async () => {
    const base = scratch();
    const stateDir = join(base, "state");
    mkdirSync(stateDir, { recursive: true });
    process.env.KOICHI_KEY_DIR = join(base, "keys");
    const credential = {
      daemonId: "d",
      clientId: "c",
      privateKey: "x",
      hostFingerprint: "f",
    };
    const err = await errorOf(connectDaemon(stateDir, false, credential, () => {}, INFO));
    expect(err instanceof Error ? err.message : String(err)).toContain("no daemon running");
  });

  test("starts a stopped daemon and connects as the program", async () => {
    const base = scratch();
    const stateDir = join(base, "state");
    process.env.KOICHI_KEY_DIR = join(base, "keys");
    const db = openLog(":memory:");
    const start = (): Promise<Daemon> => startDaemon({ catalog: defaultCatalog(), stateDir, db });
    let daemon: Daemon | null = await start();
    let client: DaemonClient | null = null;
    try {
      await runConnectCommand(["prog"], {
        stateDir,
        io: { stdout: () => {}, stderr: () => {} },
        isTTY: true,
        confirm: async () => true,
      });
      const loaded = await loadProgramCredential(stateDir, "prog");
      if (!loaded.ok) throw new Error(loaded.error);
      await daemon.close();
      daemon = null;
      const child = Object.assign(new EventEmitter(), { unref: () => undefined });
      let spawned = 0;
      client = await connectDaemon(stateDir, false, loaded.credential, () => {}, INFO, undefined, {
        startWithCredential: true,
        spawn: (() => {
          spawned += 1;
          return child;
        }) as unknown as typeof spawn,
        delay: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          daemon ??= await start().catch((e: NodeJS.ErrnoException) => {
            if (e.code === "EADDRINUSE") return null;
            throw e;
          });
        },
      });
      expect(spawned).toBe(1);
      expect(client.auth?.clientId).toBe(loaded.credential.clientId);
    } finally {
      await client?.close();
      await daemon?.close();
      db.close();
    }
  });

  test("connects on first use and replays a finished session into the fold", async () => {
    const base = scratch();
    const stateDir = join(base, "state");
    const root = join(base, "proj");
    const keyDir = join(base, "keys");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "f.txt"), "x");
    process.env.KOICHI_KEY_DIR = keyDir;
    const db = openLog(":memory:");
    const provider = scripted([{ finalAnswer: "hello back", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
    let daemon: Daemon | null = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => provider,
      pollMs: 10,
    });
    let user: DaemonClient | null = null;
    let connection: DaemonConnection | null = null;
    try {
      await runConnectCommand(["prog"], {
        stateDir,
        io: { stdout: () => {}, stderr: () => {} },
        isTTY: true,
        confirm: async () => true,
      });
      const loaded = await loadProgramCredential(stateDir, "prog");
      if (!loaded.ok) throw new Error(loaded.error);
      let connects = 0;
      connection = new DaemonConnection({
        stateDir,
        credential: loaded.credential,
        info: INFO,
        connect: (stateDirArg, noDaemon, credential, onChild, info, onNote, options) => {
          connects += 1;
          return connectDaemon(stateDirArg, noDaemon, credential, onChild, info, onNote, options);
        },
      });
      user = await connectLocal({ stateDir }, { name: "human-test", version: "0", kind: "human" });
      const created = await user.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot: root,
        mode: "build",
        attended: true,
      });
      const sessionId = created.session.sessionId;
      expect(user).not.toBeNull();
      await connection.ensureSession(sessionId);
      expect(connects).toBe(1);
      await user.request("prompt", { sessionId, text: "say hello" });
      const tracker = await connection.ensureSession(sessionId);
      const deadline = Date.now() + 5000;
      while (tracker.view.runState() !== "finished") {
        if (Date.now() > deadline) throw new Error(`turn did not finish: ${tracker.view.runState()}`);
        await connection.waitForEvent(tracker, 100);
        await connection.ensureSession(sessionId);
      }
      expect(tracker.view.answer).toBe("hello back");
      expect(tracker.view.messages().map((m) => [m.role, m.text])).toEqual([
        ["user", "say hello"],
        ["assistant", "hello back"],
      ]);
    } finally {
      await connection?.close();
      await user?.close();
      await daemon?.close();
      daemon = null;
      db.close();
    }
  });

  test("a new connection folds an already finished session from replay", async () => {
    const base = scratch();
    const stateDir = join(base, "state");
    const root = join(base, "proj");
    mkdirSync(root, { recursive: true });
    process.env.KOICHI_KEY_DIR = join(base, "keys");
    const db = openLog(":memory:");
    const provider = scripted([{ finalAnswer: "done already", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => provider,
      pollMs: 10,
    });
    let user: DaemonClient | null = null;
    let connection: DaemonConnection | null = null;
    try {
      await runConnectCommand(["prog"], {
        stateDir,
        io: { stdout: () => {}, stderr: () => {} },
        isTTY: true,
        confirm: async () => true,
      });
      const loaded = await loadProgramCredential(stateDir, "prog");
      if (!loaded.ok) throw new Error(loaded.error);
      user = await connectLocal({ stateDir }, { name: "human-test", version: "0", kind: "human" });
      const created = await user.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot: root,
        mode: "build",
        attended: true,
      });
      const sessionId = created.session.sessionId;
      await user.request("sessions.subscribe", { sessionId });
      await user.request("prompt", { sessionId, text: "go" });
      connection = new DaemonConnection({ stateDir, credential: loaded.credential, info: INFO });
      let tracker = await connection.ensureSession(sessionId);
      const deadline = Date.now() + 5000;
      while (tracker.view.runState() !== "finished") {
        if (Date.now() > deadline) throw new Error(`turn did not finish: ${tracker.view.runState()}`);
        await connection.waitForEvent(tracker, 100);
        tracker = await connection.ensureSession(sessionId);
      }
      expect(tracker.view.answer).toBe("done already");
    } finally {
      await connection?.close();
      await user?.close();
      await daemon.close();
      db.close();
    }
  });
});
