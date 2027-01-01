import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { isFolderTrusted } from "../src/config/folder-trust.ts";
import { openLog } from "../src/core/event-log.ts";
import { countsAsPerson } from "../src/core/person.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { SkillSettingsStore } from "../src/skills/settings-store.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function makeDir(prefix = "program-gates-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

const INFO = { name: "test", version: "0", kind: "human" } as const;

async function start(): Promise<{ dir: string; db: ReturnType<typeof openLog>; daemon: Daemon; person: DaemonClient }> {
  const dir = makeDir();
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: dir, db, pollMs: 10 });
  const person = await connectLocal({ stateDir: dir }, INFO);
  return { dir, db, daemon, person };
}

async function addClient(person: DaemonClient, stateDir: string, name: string, kind: "human" | "agent", scopes: string[], opts: { actsAsUser?: true; maxRuns?: number; projects?: string[] } = {}): Promise<DaemonClient> {
  const keys = generateKeyPair();
  const { client } = await person.request<{ client: { clientId: string } }>("clients.add", {
    name,
    kind,
    scopes,
    publicKey: keys.publicKey,
    ...opts,
  });
  const host = person.hello["host"] as { daemonId: string; publicKey: string };
  return connectLocal(
    {
      stateDir,
      credential: { daemonId: host.daemonId, clientId: client.clientId, privateKey: keys.privateKey, hostFingerprint: fingerprint(host.publicKey) },
    },
    INFO,
  );
}

const codeOf = (p: Promise<unknown>) => p.then(() => "no error", (e: { code?: unknown }) => e.code);

describe("countsAsPerson", () => {
  test("only people and connected programs count", () => {
    expect(countsAsPerson({ kind: "human" })).toBe(true);
    expect(countsAsPerson({ kind: "agent", actsAsUser: true })).toBe(true);
    expect(countsAsPerson({ kind: "agent" })).toBe(false);
    expect(countsAsPerson({ kind: "human", actsAsUser: true })).toBe(true);
    expect(countsAsPerson(null)).toBe(false);
  });
});

describe("granting a connected program", () => {
  test("only a real person's client with admin scope and no folder limit may add one", async () => {
    const h = await start();
    try {
      const all = ["read", "operate", "approve", "admin"];
      const plainAgent = await addClient(h.person, h.dir, "plain-admin", "agent", all);
      try {
        expect(
          await codeOf(
            plainAgent.request("clients.add", { name: "p1", kind: "agent", scopes: [...all], publicKey: generateKeyPair().publicKey, actsAsUser: true }),
          ),
        ).toBe(ERROR_CODES.forbidden_scope);
      } finally {
        await plainAgent.close();
      }
      const connected = await addClient(h.person, h.dir, "linked", "agent", all, { actsAsUser: true });
      try {
        expect(
          await codeOf(
            connected.request("clients.add", { name: "p2", kind: "agent", scopes: [...all], publicKey: generateKeyPair().publicKey, actsAsUser: true }),
          ),
        ).toBe(ERROR_CODES.forbidden_scope);
        expect(
          await codeOf(connected.request("clients.add", { name: "h2", kind: "human", scopes: [...all], publicKey: generateKeyPair().publicKey })),
        ).toBe(ERROR_CODES.forbidden_scope);
      } finally {
        await connected.close();
      }
      const noAdmin = await addClient(h.person, h.dir, "human-no-admin", "human", ["read", "operate", "approve"]);
      try {
        expect(
          await codeOf(
            noAdmin.request("clients.add", { name: "p3", kind: "agent", scopes: ["read"], publicKey: generateKeyPair().publicKey, actsAsUser: true }),
          ),
        ).toBe(ERROR_CODES.forbidden_scope);
      } finally {
        await noAdmin.close();
      }
      const limitedDir = join(h.dir, "proj");
      mkdirSync(limitedDir);
      const limited = await addClient(h.person, h.dir, "human-limited", "human", all, { projects: [limitedDir] });
      try {
        expect(
          await codeOf(
            limited.request("clients.add", { name: "p4", kind: "agent", scopes: ["read"], publicKey: generateKeyPair().publicKey, actsAsUser: true }),
          ),
        ).toBe(ERROR_CODES.forbidden_scope);
      } finally {
        await limited.close();
      }
      const ok = await h.person.request<{ client: { actsAsUser?: boolean; maxRuns?: number } }>("clients.add", {
        name: "real",
        kind: "agent",
        scopes: ["read", "operate"],
        publicKey: generateKeyPair().publicKey,
        actsAsUser: true,
        maxRuns: 1,
      });
      expect(ok.client).toMatchObject({ actsAsUser: true, maxRuns: 1 });
    } finally {
      await h.person.close();
      await h.daemon.close();
      h.db.close();
    }
  });
});

describe("folder trust and record stores accept a connected program", () => {
  test("folders.add trusts the folder for a person and a connected program, and refuses a plain agent", async () => {
    const h = await start();
    const sessions = { created: "" };
    try {
      sessions.created = (
        await h.person.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: h.dir, mode: "build" })
      ).session.sessionId;
      const all = ["read", "operate", "approve", "admin"];
      const plain = await addClient(h.person, h.dir, "folder-agent", "agent", all);
      const connected = await addClient(h.person, h.dir, "folder-program", "agent", all, { actsAsUser: true });
      try {
        const folderA = join(h.dir, "a");
        const folderB = join(h.dir, "b");
        const folderC = join(h.dir, "c");
        for (const d of [folderA, folderB, folderC]) mkdirSync(d);
        expect(await codeOf(plain.request("folders.add", { sessionId: sessions.created, path: folderA }))).toBe(ERROR_CODES.forbidden_scope);
        expect(isFolderTrusted(h.dir, folderA)).toBe(false);
        await h.person.request("folders.add", { sessionId: sessions.created, path: folderB });
        expect(isFolderTrusted(h.dir, folderB)).toBe(true);
        const res = await connected.request<{ folders: string[] }>("folders.add", { sessionId: sessions.created, path: folderC });
        expect(res.folders).toHaveLength(1);
        expect(isFolderTrusted(h.dir, folderC)).toBe(true);
        const logged = h.db
          .query("SELECT payload FROM events WHERE kind = 'folder.trusted' ORDER BY id")
          .all() as { payload: string }[];
        expect(logged.map((row) => (JSON.parse(row.payload) as { program?: string }).program)).toEqual([undefined, "folder-program"]);
      } finally {
        await plain.close();
        await connected.close();
      }
    } finally {
      await h.person.close();
      await h.daemon.close();
      h.db.close();
    }
  });

  test("folders.add refuses a folder outside a limited client's projects", async () => {
    const h = await start();
    try {
      const allowed = join(h.dir, "allowed");
      const inner = join(allowed, "inner");
      const outside = join(h.dir, "outside");
      for (const d of [allowed, inner, outside]) mkdirSync(d, { recursive: true });
      const all = ["read", "operate", "approve", "admin"];
      const limitedPerson = await addClient(h.person, h.dir, "limited-person", "human", all, { projects: [allowed] });
      const limitedProgram = await addClient(h.person, h.dir, "limited-program", "agent", all, { actsAsUser: true, projects: [allowed] });
      try {
        for (const client of [limitedPerson, limitedProgram]) {
          const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: allowed, mode: "build" });
          expect(await codeOf(client.request("folders.add", { sessionId: session.sessionId, path: outside }))).toBe(ERROR_CODES.forbidden_scope);
          expect(isFolderTrusted(h.dir, outside)).toBe(false);
          await client.request("folders.add", { sessionId: session.sessionId, path: inner });
          expect(isFolderTrusted(h.dir, inner)).toBe(true);
        }
      } finally {
        await limitedPerson.close();
        await limitedProgram.close();
      }
    } finally {
      await h.person.close();
      await h.daemon.close();
      h.db.close();
    }
  });

  test("outside approvals, always-allow and skill settings accept the flag", () => {
    const dir = makeDir();
    const person = { clientId: "c1", name: "laptop", kind: "human" as const, scopes: ["admin"] };
    const program = { clientId: "c2", name: "prog", kind: "agent" as const, scopes: ["admin"], actsAsUser: true };
    const plain = { clientId: "c3", name: "bot", kind: "agent" as const, scopes: ["admin"] };
    const item = outsideItem("mcp-server", "docs", { command: "node" }, { layer: "user", definedIn: "config.json" });
    const seen = inspectItem(item, { projectRoot: dir });
    const approvals = new OutsideApprovals(join(dir, "outside"));
    expect(() => approvals.approve(item, seen, plain)).toThrow();
    expect(approvals.approve(item, seen, program).by).toMatchObject({ name: "prog" });
    const allowed = openAllowedTools(join(dir, "allowed"));
    expect(() => allowed.allow({ tool: "t", defHash: "h", by: plain })).toThrow();
    expect(allowed.allow({ tool: "t", defHash: "h", by: { ...program, projects: [] } }).by).toMatchObject({ name: "prog" });
    const settings = new SkillSettingsStore(join(dir, "settings"));
    expect(() => settings.set({ layer: "user", name: "a" }, { pinned: true }, plain)).toThrow();
    expect(settings.set({ layer: "user", name: "a" }, { pinned: true }, { ...person, kind: "agent", actsAsUser: true })).toEqual({ pinned: true });
  });
});
