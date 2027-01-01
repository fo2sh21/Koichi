import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { CLIENTS_RUN_ID, ClientStore, type ClientRecord } from "../src/daemon/auth/client-store.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const roots: string[] = [];
const savedKeyDir = process.env.KOICHI_KEY_DIR;
afterAll(() => {
  if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = savedKeyDir;
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeDir(prefix: string): { base: string; stateDir: string; keyDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  roots.push(base);
  const stateDir = join(base, "state");
  const keyDir = join(base, "keys");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(keyDir, { recursive: true });
  process.env.KOICHI_KEY_DIR = keyDir;
  return { base, stateDir, keyDir };
}

const ALL = ["read", "operate", "approve", "admin"] as const;
const INFO = { name: "test", version: "0", kind: "human" } as const;

function logOf(db: ReturnType<typeof openLog>) {
  return readRun(db, CLIENTS_RUN_ID).map((e) => ({ seq: e.seq, kind: e.kind, payload: e.payload }));
}

describe("client store failed writes", () => {
  test("add, rename and revoke leave the list, log and file unchanged when saving fails", () => {
    const d = makeDir("client-store-fail-");
    const db = openLog(":memory:");
    try {
      const seeded = ClientStore.load(d.stateDir, db).store;
      seeded.pair(db, { name: "local", kind: "human", scopes: [...ALL], publicKey: generateKeyPair().publicKey });
      const prog = seeded.pair(db, {
        name: "prog",
        kind: "agent",
        scopes: [...ALL],
        publicKey: generateKeyPair().publicKey,
        actsAsUser: true,
      });
      const clientsJson = join(d.stateDir, "clients.json");
      const fileBefore = readFileSync(clientsJson, "utf8");
      const namesBefore = seeded.list().map((r) => r.name);
      const logBefore = logOf(db);
      const failing = ClientStore.load(d.stateDir, db, () => {
        throw new Error("disk full");
      }).store;

      expect(() =>
        failing.pair(db, {
          name: "newprog",
          kind: "agent",
          scopes: [...ALL],
          publicKey: generateKeyPair().publicKey,
          actsAsUser: true,
        }),
      ).toThrow("disk full");
      expect(failing.list().map((r) => r.name)).toEqual(namesBefore);
      expect(logOf(db)).toEqual(logBefore);
      expect(readFileSync(clientsJson, "utf8")).toBe(fileBefore);

      expect(() => failing.rename(db, prog.clientId, "renamed")).toThrow("disk full");
      expect(failing.list().map((r) => r.name)).toEqual(namesBefore);
      expect(failing.get(prog.clientId)?.name).toBe("prog");
      expect(logOf(db)).toEqual(logBefore);
      expect(readFileSync(clientsJson, "utf8")).toBe(fileBefore);

      expect(() => failing.revoke(db, prog.clientId)).toThrow("disk full");
      expect(failing.list().map((r) => r.name)).toEqual(namesBefore);
      expect(failing.get(prog.clientId)?.name).toBe("prog");
      expect(logOf(db)).toEqual(logBefore);
      expect(readFileSync(clientsJson, "utf8")).toBe(fileBefore);
    } finally {
      db.close();
    }
  });

  test("a program added by a failed write cannot sign in", async () => {
    const d = makeDir("client-store-fail-auth-");
    const db = openLog(":memory:");
    const daemonDb = openLog(":memory:");
    let daemon: Awaited<ReturnType<typeof startDaemon>> | null = null;
    let admin: Awaited<ReturnType<typeof connectLocal>> | null = null;
    try {
      const seeded = ClientStore.load(d.stateDir, db).store;
      seeded.pair(db, { name: "local", kind: "human", scopes: [...ALL], publicKey: generateKeyPair().publicKey });
      let attempted: ClientRecord[] = [];
      const failing = ClientStore.load(d.stateDir, db, (_stateDir: string, records: ClientRecord[]) => {
        attempted = records;
        throw new Error("disk full");
      }).store;
      const kp = generateKeyPair();
      expect(() =>
        failing.pair(db, {
          name: "newprog",
          kind: "agent",
          scopes: [...ALL],
          publicKey: kp.publicKey,
          actsAsUser: true,
        }),
      ).toThrow("disk full");
      const phantom = attempted.find((r) => r.name === "newprog");
      expect(phantom).toBeDefined();
      expect(failing.list().some((r) => r.name === "newprog")).toBe(false);

      daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: d.stateDir, db: daemonDb, pollMs: 10 });
      admin = await connectLocal({ stateDir: d.stateDir }, INFO);
      const host = admin.hello["host"] as { daemonId: string; publicKey: string };
      const credential = {
        daemonId: host.daemonId,
        clientId: phantom!.clientId,
        privateKey: kp.privateKey,
        hostFingerprint: fingerprint(host.publicKey),
      };
      const err = await connectLocal({ stateDir: d.stateDir, credential }, INFO).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
    } finally {
      await admin?.close().catch(() => undefined);
      await daemon?.close().catch(() => undefined);
      db.close();
      daemonDb.close();
    }
  });

  test("a save that fails inside a caller's transaction rolls back only its own event", () => {
    const d = makeDir("client-store-fail-nested-");
    const db = openLog(":memory:");
    try {
      const seeded = ClientStore.load(d.stateDir, db).store;
      const local = seeded.pair(db, { name: "local", kind: "human", scopes: [...ALL], publicKey: generateKeyPair().publicKey });
      const logBefore = logOf(db);
      const failing = ClientStore.load(d.stateDir, db, () => {
        throw new Error("disk full");
      }).store;
      db.transaction(() => {
        expect(() =>
          failing.rename(db, local.clientId, "renamed"),
        ).toThrow("disk full");
        expect(failing.list().map((r) => r.name)).toEqual(["local"]);
        expect(logOf(db)).toEqual(logBefore);
      })();
      const normal = ClientStore.load(d.stateDir, db).store;
      db.transaction(() => {
        normal.rename(db, local.clientId, "renamed");
        normal.revoke(db, local.clientId);
      })();
      expect(normal.list()).toEqual([]);
      const reloaded = ClientStore.load(d.stateDir, db).store;
      expect(reloaded.list()).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("a failed add in the daemon leaves no phantom client", async () => {
    const d = makeDir("client-store-fail-daemon-");
    const db = openLog(":memory:");
    let daemon: Awaited<ReturnType<typeof startDaemon>> | null = null;
    let admin: Awaited<ReturnType<typeof connectLocal>> | null = null;
    try {
      daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: d.stateDir, db, pollMs: 10 });
      admin = await connectLocal({ stateDir: d.stateDir }, INFO);
      const listedBefore = (await admin.request<{ clients: { name: string }[] }>("clients.list", {})).clients.map((c) => c.name);
      const logBefore = logOf(db);
      const clientsJson = join(d.stateDir, "clients.json");
      rmSync(clientsJson, { force: true });
      mkdirSync(clientsJson);
      const kp = generateKeyPair();
      const added = await admin
        .request<{ client: { clientId: string; name: string } }>("clients.add", {
          name: "newprog",
          kind: "agent",
          scopes: [...ALL],
          publicKey: kp.publicKey,
          actsAsUser: true,
        })
        .then(
          (r) => r,
          (e: unknown) => e,
        );
      expect(added).toBeInstanceOf(Error);
      const after = (await admin.request<{ clients: { name: string; clientId: string }[] }>("clients.list", {})).clients;
      expect(after.map((c) => c.name)).toEqual(listedBefore);
      expect(logOf(db)).toEqual(logBefore);
      expect(existsSync(clientsJson)).toBe(true);
      expect(lstatSync(clientsJson).isDirectory()).toBe(true);
    } finally {
      await admin?.close().catch(() => undefined);
      await daemon?.close().catch(() => undefined);
      db.close();
    }
  });
});
