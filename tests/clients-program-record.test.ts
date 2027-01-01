import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { ClientStore, CLIENTS_RUN_ID } from "../src/daemon/auth/client-store.ts";
import { isInsideProjects } from "../src/daemon/project-access.ts";
import { generateKeyPair } from "../src/daemon/auth/handshake.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { connectLocal } from "../src/client/index.ts";
import { ClientsAddParams, ClientRecordWire } from "../src/protocol/clients.ts";
import { runClientsCommand, type ClientsIO } from "../src/runtime/clients-cmd.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "clients-program-"));
  roots.push(dir);
  return dir;
}

describe("connected program record", () => {
  test("pair stores actsAsUser and maxRuns, writes them to the paired event, and load keeps them", () => {
    const dir = makeDir();
    const db = openLog(":memory:");
    try {
      const { store } = ClientStore.load(dir, db);
      const rec = store.pair(db, { name: "editor", kind: "agent", scopes: ["read", "admin"], publicKey: generateKeyPair().publicKey, actsAsUser: true, maxRuns: 3 });
      expect(rec.actsAsUser).toBe(true);
      expect(rec.maxRuns).toBe(3);
      const loaded = ClientStore.load(dir, db).store.get(rec.clientId);
      expect(loaded).toMatchObject({ name: "editor", kind: "agent", actsAsUser: true, maxRuns: 3 });
    } finally {
      db.close();
    }
  });

  test("pair refuses bad flag combinations", () => {
    const dir = makeDir();
    const db = openLog(":memory:");
    try {
      const store = ClientStore.fresh(dir);
      const pub = () => generateKeyPair().publicKey;
      expect(() => store.pair(db, { name: "a", kind: "human", scopes: ["read"], publicKey: pub(), actsAsUser: true })).toThrow(/only valid for agent/);
      expect(() => store.pair(db, { name: "b", kind: "agent", scopes: ["read"], publicKey: pub(), maxRuns: 2 })).toThrow(/only valid with actsAsUser/);
      expect(() => store.pair(db, { name: "c", kind: "agent", scopes: ["read"], publicKey: pub(), actsAsUser: true, maxRuns: 0 })).toThrow(/whole number/);
      expect(() => store.pair(db, { name: "d", kind: "agent", scopes: ["read"], publicKey: pub(), actsAsUser: true, maxRuns: 1.5 })).toThrow(/whole number/);
      expect(() => store.pair(db, { name: "e", kind: "agent", scopes: ["read"], publicKey: pub(), actsAsUser: false as unknown as true })).toThrow();
    } finally {
      db.close();
    }
  });

  test("hand-editing clients.json gives no program flag and no other authority", () => {
    const dir = makeDir();
    const db = openLog(":memory:");
    try {
      const { store } = ClientStore.load(dir, db);
      const plain = store.pair(db, { name: "plain", kind: "agent", scopes: ["read"], publicKey: generateKeyPair().publicKey });
      const file = join(dir, "clients.json");
      const records = JSON.parse(readFileSync(file, "utf8")) as Array<Record<string, unknown>>;
      records[0] = { ...records[0], actsAsUser: true, maxRuns: 5, scopes: ["read", "admin"], kind: "human" };
      writeFileSync(file, JSON.stringify(records));
      const loaded = ClientStore.load(dir, db).store.get(plain.clientId);
      expect(loaded).toMatchObject({ kind: "agent", scopes: ["read"] });
      expect(loaded?.actsAsUser).toBeUndefined();
      expect(loaded?.maxRuns).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("hand-editing maxRuns on a connected program does not change the paired limit", () => {
    const dir = makeDir();
    const db = openLog(":memory:");
    try {
      const { store } = ClientStore.load(dir, db);
      const rec = store.pair(db, { name: "linked", kind: "agent", scopes: ["read"], publicKey: generateKeyPair().publicKey, actsAsUser: true, maxRuns: 2 });
      const file = join(dir, "clients.json");
      const records = JSON.parse(readFileSync(file, "utf8")) as Array<Record<string, unknown>>;
      records[0] = { ...records[0], maxRuns: 99 };
      writeFileSync(file, JSON.stringify(records));
      const loaded = ClientStore.load(dir, db).store.get(rec.clientId);
      expect(loaded).toMatchObject({ actsAsUser: true, maxRuns: 2 });
    } finally {
      db.close();
    }
  });

  test("a limited client under the home folder keeps its projects after reload", () => {
    const dir = makeDir();
    const db = openLog(":memory:");
    try {
      const { store } = ClientStore.load(dir, db);
      const underHome = join(homedir(), "koichi-nonexistent-client-folder");
      const rec = store.pair(db, { name: "home-limited", kind: "agent", scopes: ["read"], projects: [underHome], publicKey: generateKeyPair().publicKey, actsAsUser: true });
      const paired = readRun(db, CLIENTS_RUN_ID).find((e) => e.kind === "client.paired");
      expect(paired?.payload).not.toContain(homedir());
      const loaded = ClientStore.load(dir, db);
      expect(loaded.rejected).toEqual([]);
      const kept = loaded.store.get(rec.clientId);
      expect(kept?.projects).toEqual([underHome]);
      expect(isInsideProjects(join(underHome, "sub"), kept!.projects)).toBe(true);
    } finally {
      db.close();
    }
  });

  test("hand-editing projects to widen them or to empty rejects the record", () => {
    const dir = makeDir();
    const db = openLog(":memory:");
    try {
      const { store } = ClientStore.load(dir, db);
      const allowed = join(dir, "allowed");
      const rec = store.pair(db, { name: "limited", kind: "agent", scopes: ["read"], projects: [allowed], publicKey: generateKeyPair().publicKey });
      const file = join(dir, "clients.json");
      for (const projects of [[join(dir, "wider")], []]) {
        const records = JSON.parse(readFileSync(file, "utf8")) as Array<Record<string, unknown>>;
        writeFileSync(file, JSON.stringify([{ ...records[0], projects }]));
        const loaded = ClientStore.load(dir, db);
        expect(loaded.store.get(rec.clientId)).toBeNull();
        expect(loaded.rejected.map((r) => r.clientId)).toEqual([rec.clientId]);
      }
    } finally {
      db.close();
    }
  });

  test("a limited client under the home folder can be renamed after reload", () => {
    const dir = makeDir();
    const db = openLog(":memory:");
    try {
      const { store } = ClientStore.load(dir, db);
      const underHome = join(homedir(), "koichi-nonexistent-rename-folder");
      const rec = store.pair(db, { name: "before", kind: "agent", scopes: ["read"], projects: [underHome], publicKey: generateKeyPair().publicKey });
      const reloaded = ClientStore.load(dir, db).store;
      reloaded.rename(db, rec.clientId, "after");
      const again = ClientStore.load(dir, db);
      expect(again.rejected).toEqual([]);
      expect(again.store.get(rec.clientId)).toMatchObject({ name: "after", projects: [underHome], kind: "agent", scopes: ["read"] });
    } finally {
      db.close();
    }
  });

  test("protocol schemas accept the fields only on an agent and only together", () => {
    const pub = "A".repeat(43);
    expect(ClientsAddParams.safeParse({ name: "a", kind: "agent", scopes: ["read"], publicKey: pub, actsAsUser: true, maxRuns: 2 }).success).toBe(true);
    expect(ClientsAddParams.safeParse({ name: "a", kind: "human", scopes: ["read"], publicKey: pub, actsAsUser: true }).success).toBe(false);
    expect(ClientsAddParams.safeParse({ name: "a", kind: "agent", scopes: ["read"], publicKey: pub, maxRuns: 2 }).success).toBe(false);
    expect(ClientsAddParams.safeParse({ name: "a", kind: "agent", scopes: ["read"], publicKey: pub, actsAsUser: true, maxRuns: 0 }).success).toBe(false);
    expect(
      ClientRecordWire.safeParse({
        clientId: "c1",
        name: "a",
        kind: "agent",
        scopes: ["read"],
        projects: [],
        publicKey: pub,
        createdAt: "2026-01-01T00:00:00.000Z",
        actsAsUser: true,
      }).success,
    ).toBe(true);
  });

  test("clients.list and the clients command show both fields", async () => {
    const dir = makeDir();
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: dir, db, pollMs: 10 });
    try {
      const admin = await connectLocal({ stateDir: dir }, { name: "test", version: "0", kind: "human" });
      const added = await admin.request<{ client: { clientId: string; actsAsUser?: boolean; maxRuns?: number } }>("clients.add", {
        name: "studio",
        kind: "agent",
        scopes: [...(admin.auth?.scopes ?? ["read", "admin"])],
        publicKey: generateKeyPair().publicKey,
        actsAsUser: true,
        maxRuns: 4,
      });
      expect(added.client).toMatchObject({ actsAsUser: true, maxRuns: 4 });
      await admin.close();
      const out: string[] = [];
      const io: ClientsIO = { stdout: (s) => out.push(s), stderr: (s) => out.push(s) };
      const res = await runClientsCommand(["list"], { stateDir: dir, io });
      expect(res.exitCode).toBe(0);
      const text = out.join("");
      expect(text).toContain("studio");
      expect(text).toContain("actsAsUser");
      expect(text).toContain("maxRuns");
      expect(text).toMatch(/studio agent true 4 /);
    } finally {
      await daemon.close();
      db.close();
    }
  });
});
