import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { connectLocal, ClientRpcError } from "../src/client/index.ts";
import type { Credential } from "../src/daemon/auth/credential.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

const INFO = { name: "test", version: "0", kind: "human" } as const;

interface Harness {
  dir: string;
  db: ReturnType<typeof openLog>;
  daemon: Daemon;
}

async function startTestDaemon(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "lma-clients-methods-"));
  tmpRoots.push(dir);
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: dir, db, pollMs: 10 });
  return { dir, db, daemon };
}

async function closeHarness(h: Harness): Promise<void> {
  await h.daemon.close();
  h.db.close();
}

interface AddedClient {
  clientId: string;
  name: string;
  kind: string;
  scopes: string[];
}

function credentialFor(hello: Record<string, unknown>, clientId: string, privateKey: string): Credential {
  const host = hello["host"] as { daemonId: string; publicKey: string };
  return { daemonId: host.daemonId, clientId, privateKey, hostFingerprint: fingerprint(host.publicKey) };
}

describe("clients methods", () => {
  test("list shows the local client, add then list shows the new one", async () => {
    const h = await startTestDaemon();
    try {
      const admin = await connectLocal({ stateDir: h.dir }, INFO);
      try {
        const first = await admin.request<{ clients: AddedClient[] }>("clients.list", {});
        expect(first.clients).toHaveLength(1);
        expect(first.clients[0]!.clientId).toBe(admin.auth!.clientId);
        const kp = generateKeyPair();
        const added = await admin.request<{ client: AddedClient }>("clients.add", {
          name: "helper",
          kind: "agent",
          scopes: ["read"],
          publicKey: kp.publicKey,
        });
        expect(added.client.name).toBe("helper");
        const second = await admin.request<{ clients: AddedClient[] }>("clients.list", {});
        expect(second.clients.map((c) => c.name).sort()).toEqual([first.clients[0]!.name, "helper"].sort());
      } finally {
        await admin.close();
      }
    } finally {
      await closeHarness(h);
    }
  });

  test("a read-only agent gets forbidden_scope on clients.list", async () => {
    const h = await startTestDaemon();
    try {
      const admin = await connectLocal({ stateDir: h.dir }, INFO);
      try {
        const kp = generateKeyPair();
        const added = await admin.request<{ client: AddedClient }>("clients.add", {
          name: "reader",
          kind: "agent",
          scopes: ["read"],
          publicKey: kp.publicKey,
        });
        const reader = await connectLocal(
          { stateDir: h.dir, credential: credentialFor(admin.hello, added.client.clientId, kp.privateKey) },
          INFO,
        );
        try {
          expect(reader.auth?.scopes).toEqual(["read"]);
          const err = await reader.request("clients.list", {}).then(
            () => null,
            (e: unknown) => e,
          );
          expect(err).toBeInstanceOf(ClientRpcError);
          expect((err as ClientRpcError).code).toBe(ERROR_CODES.forbidden_scope);
        } finally {
          await reader.close();
        }
      } finally {
        await admin.close();
      }
    } finally {
      await closeHarness(h);
    }
  });

  test("revoke closes that client connection and it can no longer authenticate", async () => {
    const h = await startTestDaemon();
    try {
      const admin = await connectLocal({ stateDir: h.dir }, INFO);
      try {
        const kp = generateKeyPair();
        const added = await admin.request<{ client: AddedClient }>("clients.add", {
          name: "victim",
          kind: "agent",
          scopes: ["read"],
          publicKey: kp.publicKey,
        });
        const cred = credentialFor(admin.hello, added.client.clientId, kp.privateKey);
        const victim = await connectLocal({ stateDir: h.dir, credential: cred }, INFO);
        const revoked = await admin.request<{ clientId: string }>("clients.revoke", { client: "victim" });
        expect(revoked.clientId).toBe(added.client.clientId);
        await Promise.race([
          victim.closed,
          new Promise((_, reject) => setTimeout(() => reject(new Error("victim connection was not closed")), 5000)),
        ]);
        const retry = await connectLocal({ stateDir: h.dir, credential: cred }, INFO).then(
          () => null,
          (e: unknown) => e,
        );
        expect(retry).toBeInstanceOf(ClientRpcError);
        expect((retry as ClientRpcError).code).toBe(ERROR_CODES.unauthorized);
      } finally {
        await admin.close();
      }
    } finally {
      await closeHarness(h);
    }
  });

  test("a client revoking itself gets the reply before its connection closes", async () => {
    const h = await startTestDaemon();
    try {
      const admin = await connectLocal({ stateDir: h.dir }, INFO);
      const ownId = admin.auth!.clientId;
      const revoked = await admin.request<{ clientId: string }>("clients.revoke", { client: ownId });
      expect(revoked.clientId).toBe(ownId);
      await Promise.race([
        admin.closed,
        new Promise((_, reject) => setTimeout(() => reject(new Error("self-revoked connection was not closed")), 5000)),
      ]);
    } finally {
      await closeHarness(h);
    }
  });

  test("rename by id and by name, duplicate refused, unknown is not_found, bad key refused", async () => {
    const h = await startTestDaemon();
    try {
      const admin = await connectLocal({ stateDir: h.dir }, INFO);
      try {
        const kp = generateKeyPair();
        const added = await admin.request<{ client: AddedClient }>("clients.add", {
          name: "orig",
          kind: "agent",
          scopes: ["read"],
          publicKey: kp.publicKey,
        });
        const byId = await admin.request<{ client: AddedClient }>("clients.rename", {
          client: added.client.clientId,
          name: "renamed",
        });
        expect(byId.client.name).toBe("renamed");
        const byName = await admin.request<{ client: AddedClient }>("clients.rename", {
          client: "renamed",
          name: "orig2",
        });
        expect(byName.client.clientId).toBe(added.client.clientId);
        const other = generateKeyPair();
        await admin.request("clients.add", { name: "dupe", kind: "agent", scopes: ["read"], publicKey: other.publicKey });
        const dupe = await admin.request("clients.rename", { client: "orig2", name: "dupe" }).then(
          () => null,
          (e: unknown) => e,
        );
        expect(dupe).toBeInstanceOf(ClientRpcError);
        expect((dupe as ClientRpcError).code).toBe(ERROR_CODES.invalid_params);
        const unknown = await admin.request("clients.rename", { client: "nope", name: "x" }).then(
          () => null,
          (e: unknown) => e,
        );
        expect(unknown).toBeInstanceOf(ClientRpcError);
        expect((unknown as ClientRpcError).code).toBe(ERROR_CODES.not_found);
        const unknownRevoke = await admin.request("clients.revoke", { client: "nope" }).then(
          () => null,
          (e: unknown) => e,
        );
        expect(unknownRevoke).toBeInstanceOf(ClientRpcError);
        expect((unknownRevoke as ClientRpcError).code).toBe(ERROR_CODES.not_found);
        const badKey = await admin.request("clients.add", { name: "bad", kind: "agent", scopes: ["read"], publicKey: "bogus" }).then(
          () => null,
          (e: unknown) => e,
        );
        expect(badKey).toBeInstanceOf(ClientRpcError);
        expect((badKey as ClientRpcError).code).toBe(ERROR_CODES.invalid_params);
        const shortKey = await admin.request("clients.add", { name: "bad2", kind: "agent", scopes: ["read"], publicKey: "AAAA" }).then(
          () => null,
          (e: unknown) => e,
        );
        expect(shortKey).toBeInstanceOf(ClientRpcError);
        expect((shortKey as ClientRpcError).code).toBe(ERROR_CODES.invalid_params);
        const listed = await admin.request<{ clients: AddedClient[] }>("clients.list", {});
        expect(listed.clients.some((c) => c.name === "orig2")).toBe(true);
      } finally {
        await admin.close();
      }
    } finally {
      await closeHarness(h);
    }
  });

  test("an agent with admin cannot add a human client, or give more scopes or folders than it has", async () => {
    const h = await startTestDaemon();
    const codeOf = (p: Promise<unknown>) => p.then(() => "no error", (e: { code?: unknown }) => e.code);
    try {
      const admin = await connectLocal({ stateDir: h.dir }, INFO);
      try {
        const projA = join(h.dir, "projA");
        const projB = join(h.dir, "projB");
        mkdirSync(projA);
        mkdirSync(projB);

        const agentKeys = generateKeyPair();
        const agent = await admin.request<{ client: AddedClient }>("clients.add", {
          name: "agent-admin",
          kind: "agent",
          scopes: ["read", "admin"],
          publicKey: agentKeys.publicKey,
        });
        const agentClient = await connectLocal({ stateDir: h.dir, credential: credentialFor(admin.hello, agent.client.clientId, agentKeys.privateKey) }, INFO);
        try {
          expect(
            await codeOf(agentClient.request("clients.add", { name: "forged-human", kind: "human", scopes: ["read"], publicKey: generateKeyPair().publicKey })),
          ).toBe(ERROR_CODES.forbidden_scope);
          expect(
            await codeOf(agentClient.request("clients.add", { name: "too-wide", kind: "agent", scopes: ["read", "operate", "admin"], publicKey: generateKeyPair().publicKey })),
          ).toBe(ERROR_CODES.forbidden_scope);
          const allowed = await agentClient.request<{ client: AddedClient }>("clients.add", {
            name: "helper",
            kind: "agent",
            scopes: ["read", "admin"],
            publicKey: generateKeyPair().publicKey,
          });
          expect(allowed.client.kind).toBe("agent");
          expect(allowed.client.scopes).toEqual(["read", "admin"]);
        } finally {
          await agentClient.close();
        }

        const humanKeys = generateKeyPair();
        const limited = await admin.request<{ client: AddedClient }>("clients.add", {
          name: "limited",
          kind: "human",
          scopes: ["read", "admin"],
          projects: [projA],
          publicKey: humanKeys.publicKey,
        });
        const limitedClient = await connectLocal({ stateDir: h.dir, credential: credentialFor(admin.hello, limited.client.clientId, humanKeys.privateKey) }, INFO);
        try {
          expect(
            await codeOf(limitedClient.request("clients.add", { name: "global", kind: "human", scopes: ["read"], publicKey: generateKeyPair().publicKey })),
          ).toBe(ERROR_CODES.forbidden_scope);
          expect(
            await codeOf(
              limitedClient.request("clients.add", { name: "elsewhere", kind: "human", scopes: ["read"], projects: [projB], publicKey: generateKeyPair().publicKey }),
            ),
          ).toBe(ERROR_CODES.forbidden_scope);
          const kept = await limitedClient.request<{ client: AddedClient & { projects: string[] } }>("clients.add", {
            name: "kept",
            kind: "human",
            scopes: ["read"],
            projects: [projA],
            publicKey: generateKeyPair().publicKey,
          });
          expect(kept.client.projects).toEqual([projA]);
        } finally {
          await limitedClient.close();
        }
      } finally {
        await admin.close();
      }
    } finally {
      await closeHarness(h);
    }
  });

  test("auth off makes clients.list invalid_state", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-clients-off-"));
    tmpRoots.push(dir);
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: dir, db, requireAuth: false });
    try {
      const client = await connectLocal({ stateDir: dir, credential: () => Promise.resolve(null), allowUnidentifiedDaemon: true }, INFO);
      try {
        expect(client.auth).toBeNull();
        const err = await client.request("clients.list", {}).then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(ClientRpcError);
        expect((err as ClientRpcError).code).toBe(ERROR_CODES.invalid_state);
      } finally {
        await client.close();
      }
    } finally {
      await daemon.close();
      db.close();
    }
  });
});
