import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { openLog } from "../src/core/event-log.ts";
import { markInside } from "../src/core/inside.ts";
import { generateKeyPair } from "../src/daemon/auth/handshake.ts";
import { fileKeyBackend, type KeyBackend } from "../src/daemon/auth/key-store.ts";
import { programKeyName } from "../src/daemon/auth/program-credential.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { runCli } from "../src/runtime/cli.ts";
import { runConnectCommand, runDisconnectCommand, type ConnectIO } from "../src/runtime/connect-cmd.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const roots: string[] = [];
const savedKeyDir = process.env.KOICHI_KEY_DIR;
const savedInside = process.env.KOICHI_INSIDE;

afterAll(() => {
  if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = savedKeyDir;
  if (savedInside === undefined) delete process.env.KOICHI_INSIDE;
  else process.env.KOICHI_INSIDE = savedInside;
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const INFO = { name: "test", version: "0", kind: "human" } as const;

interface Harness {
  base: string;
  stateDir: string;
  keyDir: string;
  db: ReturnType<typeof openLog>;
  daemon: Daemon;
}

async function harness(): Promise<Harness> {
  const base = mkdtempSync(join(tmpdir(), "lma-connect-cmd-"));
  roots.push(base);
  const stateDir = join(base, "state");
  const keyDir = join(base, "keys");
  process.env.KOICHI_KEY_DIR = keyDir;
  delete process.env.KOICHI_INSIDE;
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, pollMs: 10 });
  return { base, stateDir, keyDir, db, daemon };
}

async function close(h: Harness): Promise<void> {
  await h.daemon.close();
  h.db.close();
}

function capture(): { out: string[]; err: string[]; io: ConnectIO } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) } };
}

interface ListedClient {
  clientId: string;
  name: string;
  kind: string;
  scopes: string[];
  projects: string[];
  actsAsUser?: true;
  maxRuns?: number;
}

async function listClients(stateDir: string): Promise<ListedClient[]> {
  const client = await connectLocal({ stateDir }, INFO);
  try {
    return (await client.request<{ clients: ListedClient[] }>("clients.list", {})).clients;
  } finally {
    await client.close();
  }
}

function storedRecords(stateDir: string): Array<{ clientId: string; name: string }> {
  try {
    return JSON.parse(readFileSync(join(stateDir, "clients.json"), "utf8")) as Array<{ clientId: string; name: string }>;
  } catch {
    return [];
  }
}

describe("koichi connect and disconnect", () => {
  test("yes connects with defaults, stores the key, and prints how to add Koichi", async () => {
    const h = await harness();
    try {
      const { out, err, io } = capture();
      const questions: string[] = [];
      const res = await runConnectCommand(["notes"], {
        stateDir: h.stateDir,
        io,
        isTTY: true,
        confirm: async (q) => {
          questions.push(q);
          return true;
        },
      });
      expect(res.exitCode).toBe(0);
      expect(err.join("")).toBe("");
      expect(questions).toHaveLength(1);
      expect(questions[0]).toContain("notes will be able to do everything you can do in Koichi");
      expect(questions[0]).toContain("start runs in any mode");
      expect(questions[0]).toContain("approve outside programs");
      expect(questions[0]).toContain("change settings");
      expect(questions[0]).not.toContain("Limits:");
      const record = storedRecords(h.stateDir).find((r) => r.name === "notes");
      expect(record).toBeDefined();
      const listed = (await listClients(h.stateDir)).find((c) => c.name === "notes");
      expect(listed).toMatchObject({
        name: "notes",
        kind: "agent",
        actsAsUser: true,
        scopes: ["read", "operate", "approve", "admin"],
        projects: [],
      });
      expect(listed?.maxRuns).toBeUndefined();
      const keyFile = join(h.keyDir, programKeyName(record!.clientId));
      expect(existsSync(keyFile)).toBe(true);
      const privateKey = (JSON.parse(readFileSync(keyFile, "utf8")) as { privateKey: string }).privateKey;
      const text = out.join("");
      expect(text).not.toContain(privateKey);
      expect(err.join("")).not.toContain(privateKey);
      expect(text).toContain("mcp-serve");
      expect(text).toContain("--program notes");
      expect(text).toContain('"mcpServers"');
      const block = JSON.parse(text.slice(text.indexOf('{\n  "mcpServers"'))) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(Object.keys(block.mcpServers)).toEqual(["koichi"]);
      expect(block.mcpServers["koichi"]?.args).toContain("mcp-serve");
      expect(block.mcpServers["koichi"]?.args).toContain("notes");
      expect(text).toContain("notes");
      expect(text).not.toContain("--state-dir");
      expect(text).toContain(process.execPath);
    } finally {
      await close(h);
    }
  });

  test("flags narrow scopes, projects and runs, and the question lists them", async () => {
    const h = await harness();
    try {
      const { out, err, io } = capture();
      const questions: string[] = [];
      const p1 = join(h.base, "p1");
      const p2 = join(h.base, "p2");
      mkdirSync(p1, { recursive: true });
      mkdirSync(p2, { recursive: true });
      const res = await runConnectCommand(
        ["linked", "--projects", `${p1},${p2}`, "--scopes", "read,operate", "--max-runs", "2", "--state-dir", h.stateDir],
        {
          io,
          isTTY: true,
          confirm: async (q) => {
            questions.push(q);
            return true;
          },
        },
      );
      expect(res.exitCode).toBe(0);
      expect(err.join("")).toBe("");
      expect(questions[0]).toContain("scopes: read, operate");
      expect(questions[0]).toContain(`projects: ${p1}, ${p2}`);
      expect(questions[0]).toContain("at most 2 runs at once");
      const listed = (await listClients(h.stateDir)).find((c) => c.name === "linked");
      expect(listed).toMatchObject({
        kind: "agent",
        actsAsUser: true,
        scopes: ["read", "operate"],
        projects: [p1, p2],
        maxRuns: 2,
      });
      expect(out.join("")).toContain("--state-dir");
      expect(out.join("")).toContain("--program linked");
    } finally {
      await close(h);
    }
  });

  test("--projects refuses a path that is not an existing folder before asking", async () => {
    const h = await harness();
    try {
      const missing = join(h.base, "no-such-folder");
      const notDir = join(h.base, "not-a-folder.txt");
      writeFileSync(notDir, "x");
      for (const bad of [missing, notDir]) {
        const { err, io } = capture();
        let asked = false;
        const res = await runConnectCommand(["badproj", "--projects", bad], {
          stateDir: h.stateDir,
          io,
          isTTY: true,
          confirm: async () => {
            asked = true;
            return true;
          },
        });
        expect(res.exitCode).toBe(3);
        expect(asked).toBe(false);
        expect(err.join("")).toContain(bad);
        expect((await listClients(h.stateDir)).map((c) => c.name)).not.toContain("badproj");
      }
    } finally {
      await close(h);
    }
  });

  test("no changes nothing, and a non-terminal is refused before asking", async () => {
    const h = await harness();
    try {
      const no = capture();
      let asked = false;
      const refused = await runConnectCommand(["nope"], {
        stateDir: h.stateDir,
        io: no.io,
        isTTY: true,
        confirm: async () => {
          asked = true;
          return false;
        },
      });
      expect(asked).toBe(true);
      expect(refused.exitCode).toBe(3);
      expect(no.err.join("")).toContain("nothing changed");
      expect((await listClients(h.stateDir)).map((c) => c.name)).not.toContain("nope");
      expect(existsSync(join(h.keyDir, "program-nope"))).toBe(false);

      const notTty = capture();
      let askedTty = false;
      const res = await runConnectCommand(["nope"], {
        stateDir: h.stateDir,
        io: notTty.io,
        isTTY: false,
        confirm: async () => {
          askedTty = true;
          return true;
        },
      });
      expect(askedTty).toBe(false);
      expect(res.exitCode).toBe(3);
      expect(notTty.err.join("")).toMatch(/terminal/i);
      expect((await listClients(h.stateDir)).map((c) => c.name)).not.toContain("nope");
    } finally {
      await close(h);
    }
  });

  test("connect and disconnect refuse inside a Koichi run", async () => {
    const h = await harness();
    try {
      const ok = capture();
      const made = await runConnectCommand(["insideprog"], {
        stateDir: h.stateDir,
        io: ok.io,
        isTTY: true,
        confirm: async () => true,
      });
      expect(made.exitCode).toBe(0);
      markInside(h.stateDir);
      const conn = capture();
      const refused = await runConnectCommand(["another"], {
        stateDir: h.stateDir,
        io: conn.io,
        isTTY: true,
        confirm: async () => true,
      });
      expect(refused.exitCode).toBe(3);
      expect(conn.err.join("")).toContain("already running inside this state folder");
      expect((await listClients(h.stateDir)).map((c) => c.name)).not.toContain("another");
      const disc = capture();
      const dres = await runDisconnectCommand(["insideprog"], { stateDir: h.stateDir, io: disc.io });
      expect(dres.exitCode).toBe(3);
      expect(disc.err.join("")).toContain("already running inside this state folder");
      expect((await listClients(h.stateDir)).map((c) => c.name)).toContain("insideprog");
    } finally {
      await close(h);
    }
  });

  test("a duplicate name points to koichi disconnect", async () => {
    const h = await harness();
    try {
      const first = capture();
      expect(
        (
          await runConnectCommand(["taken"], {
            stateDir: h.stateDir,
            io: first.io,
            isTTY: true,
            confirm: async () => true,
          })
        ).exitCode,
      ).toBe(0);
      const second = capture();
      let asked = false;
      const res = await runConnectCommand(["taken"], {
        stateDir: h.stateDir,
        io: second.io,
        isTTY: true,
        confirm: async () => {
          asked = true;
          return true;
        },
      });
      expect(res.exitCode).toBe(3);
      expect(asked).toBe(false);
      expect(second.err.join("")).toContain("koichi disconnect taken");
      expect((await listClients(h.stateDir)).filter((c) => c.name === "taken")).toHaveLength(1);
    } finally {
      await close(h);
    }
  });

  test("failed key storing revokes the client and says so", async () => {
    const h = await harness();
    try {
      const real = fileKeyBackend(h.keyDir);
      const failing: KeyBackend = {
        get: (name) => real.get(name),
        delete: (name) => real.delete(name),
        set: async () => {
          throw new Error("disk full");
        },
      };
      const { err, io } = capture();
      const res = await runConnectCommand(["half"], {
        stateDir: h.stateDir,
        io,
        isTTY: true,
        confirm: async () => true,
        keyBackend: failing,
      });
      expect(res.exitCode).toBe(3);
      expect(err.join("")).toMatch(/revoked/i);
      expect(err.join("")).toContain("disk full");
      expect((await listClients(h.stateDir)).map((c) => c.name)).not.toContain("half");
      const leftovers = storedRecords(h.stateDir).filter((r) => r.name === "half");
      expect(leftovers).toHaveLength(0);
    } finally {
      await close(h);
    }
  });

  test("disconnect revokes a connected program, closes a live connection, and deletes its key", async () => {
    const h = await harness();
    let live: DaemonClient | null = null;
    try {
      const made = capture();
      expect(
        (
          await runConnectCommand(["liveprog"], {
            stateDir: h.stateDir,
            io: made.io,
            isTTY: true,
            confirm: async () => true,
          })
        ).exitCode,
      ).toBe(0);
      const record = storedRecords(h.stateDir).find((r) => r.name === "liveprog")!;
      const keyFile = join(h.keyDir, programKeyName(record.clientId));
      const credential = JSON.parse(readFileSync(keyFile, "utf8")) as {
        daemonId: string;
        clientId: string;
        privateKey: string;
        hostFingerprint: string;
      };
      live = await connectLocal({ stateDir: h.stateDir, credential }, { name: "other-program", version: "0", kind: "agent" });
      expect((await live.request<{ clients: ListedClient[] }>("clients.list", {})).clients.length).toBeGreaterThan(0);
      const { out, err, io } = capture();
      const res = await runDisconnectCommand(["liveprog"], { stateDir: h.stateDir, io });
      expect(res.exitCode).toBe(0);
      expect(err.join("")).toBe("");
      expect(out.join("")).toContain("disconnected");
      expect(out.join("")).toContain("liveprog");
      expect(existsSync(keyFile)).toBe(false);
      expect((await listClients(h.stateDir)).map((c) => c.name)).not.toContain("liveprog");
      const closed = await Promise.race([
        live.closed.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 3000)),
      ]);
      expect(closed).toBe(true);
    } finally {
      await live?.close().catch(() => undefined);
      await close(h);
    }
  });

  test("disconnect only removes connected programs and tolerates a missing key", async () => {
    const h = await harness();
    try {
      const admin = await connectLocal({ stateDir: h.stateDir }, INFO);
      try {
        await admin.request("clients.add", {
          name: "plainagent",
          kind: "agent",
          scopes: ["read"],
          publicKey: generateKeyPair().publicKey,
        });
      } finally {
        await admin.close();
      }
      const plain = capture();
      const res = await runDisconnectCommand(["plainagent"], { stateDir: h.stateDir, io: plain.io });
      expect(res.exitCode).toBe(3);
      expect(plain.err.join("")).toContain("koichi clients revoke plainagent");
      expect((await listClients(h.stateDir)).map((c) => c.name)).toContain("plainagent");

      const made = capture();
      expect(
        (
          await runConnectCommand(["nokey"], {
            stateDir: h.stateDir,
            io: made.io,
            isTTY: true,
            confirm: async () => true,
          })
        ).exitCode,
      ).toBe(0);
      const record = storedRecords(h.stateDir).find((r) => r.name === "nokey")!;
      rmSync(join(h.keyDir, programKeyName(record.clientId)), { force: true });
      const done = capture();
      const res2 = await runDisconnectCommand(["nokey"], { stateDir: h.stateDir, io: done.io });
      expect(res2.exitCode).toBe(0);
      expect(done.out.join("")).toContain("nokey");
      expect((await listClients(h.stateDir)).map((c) => c.name)).not.toContain("nokey");
    } finally {
      await close(h);
    }
  });

  test("cli routes connect and disconnect", async () => {
    const h = await harness();
    const errored: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => {
      errored.push(String(chunk));
      return true;
    };
    try {
      const made = await runCli(["connect", "cliprogram", "--state-dir", h.stateDir]);
      expect(made.exitCode).toBe(3);
      const disc = await runCli(["disconnect", "missing", "--state-dir", h.stateDir]);
      expect(disc.exitCode).toBe(3);
      expect(errored.join("")).not.toContain("unknown cli command");
    } finally {
      process.stderr.write = origWrite;
      await close(h);
    }
  });
});
