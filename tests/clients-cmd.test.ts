import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { connectLocal } from "../src/client/index.ts";
import { readCredentialFile } from "../src/daemon/auth/credential.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { runClientsCommand, type ClientsIO } from "../src/runtime/clients-cmd.ts";
import { runCli } from "../src/runtime/cli.ts";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

const INFO = { name: "test", version: "0", kind: "human" } as const;
const dbByDir = new Map<string, ReturnType<typeof openLog>>();

interface Harness {
  dir: string;
  db: ReturnType<typeof openLog>;
  daemon: Daemon;
}

async function startTestDaemon(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "lma-clients-cmd-"));
  tmpRoots.push(dir);
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: dir, db, pollMs: 10 });
  dbByDir.set(dir, db);
  return { dir, db, daemon };
}

async function closeHarness(h: Harness): Promise<void> {
  await h.daemon.close();
  h.db.close();
}

function capture(): { out: string[]; err: string[]; io: ClientsIO } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) } };
}

interface ListedClient {
  clientId: string;
  name: string;
}

function authFailures(stateDir: string): string {
  const db = dbByDir.get(stateDir);
  if (!db) return "no db";
  return JSON.stringify(readRun(db, "daemon-clients").filter((e) => e.kind === "client.auth_failed").map((e) => e.payload));
}

async function listNames(stateDir: string): Promise<string[]> {
  const admin = await connectLocal({ stateDir }, INFO).catch((e: unknown) => {
    throw new Error(`${e instanceof Error ? e.message : String(e)}; logged auth failures: ${authFailures(stateDir)}`);
  });
  try {
    const res = await admin.request<{ clients: ListedClient[] }>("clients.list", {});
    return res.clients.map((c) => c.name);
  } finally {
    await admin.close();
  }
}

describe("clients CLI", () => {
  test("add writes a credential that authenticates with the requested scopes", async () => {
    const h = await startTestDaemon();
    try {
      const { out, err, io } = capture();
      const outPath = join(h.dir, "helper1.json");
      const res = await runClientsCommand(
        ["add", "--name", "helper1", "--kind", "agent", "--scopes", "read,operate", "--out", outPath],
        { stateDir: h.dir, io },
      );
      expect(res.exitCode).toBe(0);
      const cred = readCredentialFile(outPath);
      const client = await connectLocal({ stateDir: h.dir, credential: cred }, INFO);
      try {
        expect(client.auth?.scopes).toEqual(["read", "operate"]);
      } finally {
        await client.close();
      }
      const combined = out.join("") + err.join("");
      expect(combined).not.toContain(cred.privateKey);
      expect(out.join("")).toContain("helper1");
      expect(out.join("")).toContain(outPath);
    } finally {
      await closeHarness(h);
    }
  });

  test("missing --scopes exits 3 without contacting the daemon", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-clients-nodaemon-"));
    tmpRoots.push(dir);
    const { out, err, io } = capture();
    const res = await runClientsCommand(["add", "--name", "x", "--kind", "agent", "--out", join(dir, "o.json")], {
      stateDir: dir,
      io,
    });
    expect(res.exitCode).toBe(3);
    expect(err.join("")).toMatch(/scopes/i);
    expect(out.join("")).toBe("");
  });

  test("existing --out exits 3 and leaves the file and the daemon untouched", async () => {
    const h = await startTestDaemon();
    try {
      const outPath = join(h.dir, "taken.json");
      writeFileSync(outPath, "old");
      const { out, err, io } = capture();
      const res = await runClientsCommand(
        ["add", "--name", "newcomer", "--kind", "agent", "--scopes", "read", "--out", outPath],
        { stateDir: h.dir, io },
      );
      expect(res.exitCode).toBe(3);
      expect(err.join("")).toMatch(/already exists/);
      expect(readFileSync(outPath, "utf8")).toBe("old");
      expect(await listNames(h.dir)).not.toContain("newcomer");
      expect(out.join("")).toBe("");
    } finally {
      await closeHarness(h);
    }
  });

  test("list prints a table and --json prints parseable records", async () => {
    const h = await startTestDaemon();
    try {
      const setup = capture();
      const addRes = await runClientsCommand(
        ["add", "--name", "listed1", "--kind", "agent", "--scopes", "read", "--out", join(h.dir, "listed1.json")],
        { stateDir: h.dir, io: setup.io },
      );
      expect(addRes.exitCode).toBe(0);
      const table = capture();
      const tableRes = await runClientsCommand(["list"], { stateDir: h.dir, io: table.io });
      expect(tableRes.exitCode).toBe(0);
      expect(table.out.join("")).toContain("listed1");
      const js = capture();
      const jsonRes = await runClientsCommand(["list", "--json"], { stateDir: h.dir, io: js.io });
      expect(jsonRes.exitCode).toBe(0);
      const parsed = JSON.parse(js.out.join("")) as { clients: ListedClient[] };
      expect(parsed.clients.map((c) => c.name)).toContain("listed1");
    } finally {
      await closeHarness(h);
    }
  });

  test("revoke and rename by name work, unknown revoke exits 3", async () => {
    const h = await startTestDaemon();
    try {
      const setup = capture();
      expect(
        (
          await runClientsCommand(
            ["add", "--name", "temp1", "--kind", "agent", "--scopes", "read", "--out", join(h.dir, "t1.json")],
            { stateDir: h.dir, io: setup.io },
          )
        ).exitCode,
      ).toBe(0);
      expect(
        (
          await runClientsCommand(
            ["add", "--name", "temp2", "--kind", "agent", "--scopes", "read", "--out", join(h.dir, "t2.json")],
            { stateDir: h.dir, io: setup.io },
          )
        ).exitCode,
      ).toBe(0);
      const revoke = capture();
      expect((await runClientsCommand(["revoke", "temp1"], { stateDir: h.dir, io: revoke.io })).exitCode).toBe(0);
      expect(revoke.out.join("")).toContain("revoked");
      expect(await listNames(h.dir)).not.toContain("temp1");
      const rename = capture();
      expect((await runClientsCommand(["rename", "temp2", "temp3"], { stateDir: h.dir, io: rename.io })).exitCode).toBe(0);
      expect(rename.out.join("")).toContain("temp3");
      expect(await listNames(h.dir)).toContain("temp3");
      const missing = capture();
      expect((await runClientsCommand(["revoke", "ghost"], { stateDir: h.dir, io: missing.io })).exitCode).toBe(3);
      expect(missing.err.join("")).toMatch(/unknown client/);
    } finally {
      await closeHarness(h);
    }
  });

  test("a duplicate add exits 3 without leaking the stored private key", async () => {
    const h = await startTestDaemon();
    try {
      const first = capture();
      const outPath = join(h.dir, "dup.json");
      expect(
        (
          await runClientsCommand(["add", "--name", "dupe", "--kind", "agent", "--scopes", "read", "--out", outPath], {
            stateDir: h.dir,
            io: first.io,
          })
        ).exitCode,
      ).toBe(0);
      const stored = readCredentialFile(outPath);
      const second = capture();
      const res = await runClientsCommand(
        ["add", "--name", "dupe", "--kind", "agent", "--scopes", "read", "--out", join(h.dir, "dup2.json")],
        { stateDir: h.dir, io: second.io },
      );
      expect(res.exitCode).toBe(3);
      expect(second.err.join("")).toMatch(/duplicate/);
      const combined = second.out.join("") + second.err.join("");
      expect(combined).not.toContain(stored.privateKey);
    } finally {
      await closeHarness(h);
    }
  });

  test("invalid kind and scopes exit 3 before connecting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-clients-badflags-"));
    tmpRoots.push(dir);
    const badKind = capture();
    expect(
      (
        await runClientsCommand(["add", "--name", "k", "--kind", "robot", "--scopes", "read", "--out", join(dir, "k.json")], {
          stateDir: dir,
          io: badKind.io,
        })
      ).exitCode,
    ).toBe(3);
    expect(badKind.err.join("")).toMatch(/kind/i);
    const badScopes = capture();
    expect(
      (
        await runClientsCommand(["add", "--name", "s", "--kind", "agent", "--scopes", "read,bogus", "--out", join(dir, "s.json")], {
          stateDir: dir,
          io: badScopes.io,
        })
      ).exitCode,
    ).toBe(3);
    expect(badScopes.err.join("")).toMatch(/scopes/i);
  });

  test("clients routes through runCli for list and usage errors", async () => {
    const h = await startTestDaemon();
    const errored: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => {
      errored.push(String(chunk));
      return true;
    };
    try {
      const listed = await runCli(["clients", "list", "--json", "--state-dir", h.dir]);
      expect(listed.exitCode).toBe(0);
      const usage = await runCli(["clients", "add", "--name", "x", "--state-dir", h.dir]);
      expect(usage.exitCode).toBe(3);
      expect(errored.join("")).toMatch(/scopes|usage/i);
    } finally {
      process.stderr.write = origWrite;
      await closeHarness(h);
    }
  });
});
