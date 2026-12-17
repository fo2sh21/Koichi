import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal, ClientRpcError } from "../src/client/index.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import type { Credential } from "../src/daemon/auth/credential.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { assertProjectAccess } from "../src/daemon/project-access.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph, type GraphManifestSpec } from "../src/graph/nodes.ts";
import { resolveGraphRunSetup } from "../src/runtime/graph-run.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { scripted } from "./scripted-provider.ts";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

const INFO = { name: "test", version: "0", kind: "human" } as const;

type Db = ReturnType<typeof openLog>;
type DaemonClient = Awaited<ReturnType<typeof connectLocal>>;

interface Harness {
  base: string;
  root: string;
  stateDir: string;
  db: Db;
  daemon: Daemon;
  client: DaemonClient;
}

async function startHarness(factory: () => Provider): Promise<Harness> {
  const base = mkdtempSync(join(tmpdir(), "lma-runs-"));
  tmpRoots.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "f.txt"), "file-bytes");
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: factory, pollMs: 10 });
  const client = await connectLocal({ stateDir }, INFO);
  return { base, root, stateDir, db, daemon, client };
}

async function closeHarness(h: Harness): Promise<void> {
  try {
    await h.client.close();
  } catch {}
  await h.daemon.close();
  h.db.close();
}

function hangingProvider(): Provider {
  return {
    id: "hang",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    async *send(): AsyncIterable<StreamEvent> {
      await new Promise<never>(() => {});
      yield { type: "finish", reason: "stop" };
    },
  };
}

function loopManifest(): GraphManifestSpec {
  return {
    id: "runs-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

async function waitRunRow(db: Db, runId: string): Promise<string> {
  const deadline = Date.now() + 15000;
  for (;;) {
    const row = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
    if (row) return row.status;
    if (Date.now() > deadline) throw new Error(`run ${runId} never appeared`);
    await Bun.sleep(25);
  }
}

async function waitTerminal(db: Db, runId: string): Promise<string> {
  const terminal = new Set(["succeeded", "failed", "cancelled", "timed_out", "interrupted", "done_unverified"]);
  const deadline = Date.now() + 15000;
  for (;;) {
    const row = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
    if (row && terminal.has(row.status)) return row.status;
    if (Date.now() > deadline) throw new Error(`run ${runId} never reached terminal, last=${row?.status}`);
    await Bun.sleep(25);
  }
}

async function expectCode(p: Promise<unknown>, code: number): Promise<void> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ClientRpcError);
  expect((err as ClientRpcError).code).toBe(code);
}

function credentialFor(hello: Record<string, unknown>, clientId: string, privateKey: string): Credential {
  const host = hello["host"] as { daemonId: string; publicKey: string };
  return { daemonId: host.daemonId, clientId, privateKey, hostFingerprint: fingerprint(host.publicKey) };
}

describe("runs methods", () => {
  test("start runs the manifest, list shows it, same events as the shared setup", async () => {
    const provider = scripted([]);
    const h = await startHarness(() => provider);
    try {
      const manifest = buildDirectGraph({ id: "runs-echo", tool: "read_file", args: { path: "f.txt" } });
      const started = await h.client.request<{ runId: string }>("runs.start", { manifest, mode: "build", projectRoot: h.root });
      expect(typeof started.runId).toBe("string");
      expect(await waitTerminal(h.db, started.runId)).toBe("succeeded");

      const listed = await h.client.request<{ runs: { runId: string; status: string; mode?: string }[] }>("runs.list", {});
      const entry = listed.runs.find((r) => r.runId === started.runId);
      expect(entry).toMatchObject({ runId: started.runId, status: "succeeded", mode: "build" });

      const setup = resolveGraphRunSetup({ catalog: defaultCatalog(), mode: "build", projectRoot: h.root, stateDir: h.stateDir, providerFactory: () => provider });
      expect(setup.ok).toBe(true);
      if (!setup.ok) throw new Error("setup failed");
      const db2 = openLog(":memory:");
      try {
        const out = await runGraph(db2, "direct-echo", manifest, setup.execOpts);
        expect(out.status).toBe("succeeded");
        const kindsA = readRun(h.db, started.runId).map((e) => e.kind);
        const kindsB = readRun(db2, "direct-echo").map((e) => e.kind);
        expect(kindsA).toEqual(kindsB);
        const normalize = (v: unknown): unknown => {
          if (Array.isArray(v)) return v.map(normalize);
          if (typeof v !== "object" || v === null) return v;
          const out: Record<string, unknown> = {};
          for (const [k, val] of Object.entries(v)) {
            if (k === "proposalId" || k === "approvedEventId") continue;
            out[k] = normalize(val);
          }
          return out;
        };
        const resultOf = (db: Db, runId: string) =>
          readRun(db, runId)
            .filter((e) => e.kind === "tool.result")
            .map((e) => normalize(JSON.parse(e.payload)));
        expect(resultOf(h.db, started.runId)).toEqual(resultOf(db2, "direct-echo"));
      } finally {
        db2.close();
      }
    } finally {
      await closeHarness(h);
    }
  });

  test("bad manifest and bad root are invalid_params", async () => {
    const provider = scripted([]);
    const h = await startHarness(() => provider);
    try {
      const manifest = buildDirectGraph({ id: "runs-bad", tool: "read_file", args: { path: "f.txt" } });
      await expectCode(
        h.client.request("runs.start", { manifest, mode: "build", projectRoot: join(h.base, "nope") }),
        ERROR_CODES.invalid_params,
      );
      await expectCode(h.client.request("runs.start", { manifest, mode: "build", projectRoot: "proj" }), ERROR_CODES.invalid_params);
      const unknownTool = buildDirectGraph({ id: "runs-bad-tool", tool: "definitely_not_a_tool", args: {} });
      await expectCode(h.client.request("runs.start", { manifest: unknownTool, mode: "build", projectRoot: h.root }), ERROR_CODES.invalid_params);
    } finally {
      await closeHarness(h);
    }
  });

  test("list shows the run with its final status and hides session turns", async () => {
    const provider = scripted([{ finalAnswer: "hi", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
    const h = await startHarness(() => provider);
    try {
      const manifest = buildDirectGraph({ id: "runs-shown", tool: "read_file", args: { path: "f.txt" } });
      const started = await h.client.request<{ runId: string }>("runs.start", { manifest, mode: "build", projectRoot: h.root });
      expect(await waitTerminal(h.db, started.runId)).toBe("succeeded");

      const created = await h.client.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: h.root, mode: "build" });
      const sessionId = created.session.sessionId;
      await h.client.request("prompt", { sessionId, text: "say hi" });
      const turnRow = await (async () => {
        const deadline = Date.now() + 15000;
        for (;;) {
          const row = h.db
            .query("SELECT payload FROM events WHERE kind = 'session.turn_started' ORDER BY seq DESC LIMIT 1")
            .get() as { payload: string } | null;
          if (row) return row;
          if (Date.now() > deadline) throw new Error("no turn started");
          await Bun.sleep(25);
        }
      })();
      const turnId = (JSON.parse(turnRow.payload) as { runId: string }).runId;
      expect(await waitTerminal(h.db, turnId)).toBe("succeeded");

      const listed = await h.client.request<{ runs: { runId: string; status: string }[] }>("runs.list", {});
      const ids = listed.runs.map((r) => r.runId);
      expect(ids).toContain(started.runId);
      expect(ids).not.toContain(turnId);
      expect(listed.runs.find((r) => r.runId === started.runId)?.status).toBe("succeeded");
    } finally {
      await closeHarness(h);
    }
  });

  test("cancel mid-run ends interrupted with a consistent log, repeat cancel is invalid_state", async () => {
    const h = await startHarness(hangingProvider);
    try {
      const started = await h.client.request<{ runId: string }>("runs.start", { manifest: loopManifest(), mode: "build", projectRoot: h.root });
      expect(await waitRunRow(h.db, started.runId)).toBe("running");
      const cancelled = await h.client.request<{ runId: string }>("runs.cancel", { runId: started.runId });
      expect(cancelled).toEqual({ runId: started.runId });
      expect(await waitTerminal(h.db, started.runId)).toBe("interrupted");
      expect(readRun(h.db, started.runId).some((e) => e.kind === "run.interrupted")).toBe(true);
      expect(verifyProjections(h.db, started.runId).ok).toBe(true);
      await expectCode(h.client.request("runs.cancel", { runId: started.runId }), ERROR_CODES.invalid_state);
      await expectCode(h.client.request("runs.cancel", { runId: "run-does-not-exist" }), ERROR_CODES.not_found);
    } finally {
      await closeHarness(h);
    }
  });

  test("restricted client is project-scoped and auto needs approve", async () => {
    const provider = scripted([]);
    const h = await startHarness(() => provider);
    const otherBase = mkdtempSync(join(tmpdir(), "lma-runs-other-"));
    tmpRoots.push(otherBase);
    const otherRoot = join(otherBase, "proj");
    mkdirSync(otherRoot, { recursive: true });
    writeFileSync(join(otherRoot, "g.txt"), "other-bytes");
    const manifestFor = (root: string) => buildDirectGraph({ id: "runs-scoped", tool: "read_file", args: { path: root === h.root ? "f.txt" : "g.txt" } });
    try {
      const kp = generateKeyPair();
      const added = await h.client.request<{ client: { clientId: string } }>("clients.add", {
        name: "scoped",
        kind: "agent",
        scopes: ["operate", "read"],
        projects: [h.root],
        publicKey: kp.publicKey,
      });
      const scoped = await connectLocal({ stateDir: h.stateDir, credential: credentialFor(h.client.hello, added.client.clientId, kp.privateKey) }, INFO);
      try {
        await expectCode(
          scoped.request("runs.start", { manifest: manifestFor(otherRoot), mode: "build", projectRoot: otherRoot }),
          ERROR_CODES.forbidden_scope,
        );
        await expectCode(
          scoped.request("runs.start", { manifest: manifestFor(h.root), mode: "auto", projectRoot: h.root }),
          ERROR_CODES.forbidden_scope,
        );
        const other = await h.client.request<{ runId: string }>("runs.start", { manifest: manifestFor(otherRoot), mode: "build", projectRoot: otherRoot });
        expect(await waitTerminal(h.db, other.runId)).toBe("succeeded");
        await expectCode(scoped.request("runs.cancel", { runId: other.runId }), ERROR_CODES.not_found);
        const listedOther = await scoped.request<{ runs: { runId: string }[] }>("runs.list", {});
        expect(listedOther.runs.map((r) => r.runId)).not.toContain(other.runId);
        const own = await scoped.request<{ runId: string }>("runs.start", { manifest: manifestFor(h.root), mode: "build", projectRoot: h.root });
        expect(await waitTerminal(h.db, own.runId)).toBe("succeeded");
        const listedOwn = await scoped.request<{ runs: { runId: string }[] }>("runs.list", {});
        expect(listedOwn.runs.map((r) => r.runId)).toContain(own.runId);
      } finally {
        await scoped.close();
      }
    } finally {
      await closeHarness(h);
    }
  });
});

describe("runs-access-unrecorded", () => {
  test("a restricted client cannot cancel a run with no recorded project", () => {
    const db = openLog(":memory:");
    startRun(db, "run-unrecorded");
    const ctx = { connectionId: "k", channel: "pipe", client: { clientId: "c", name: "n", kind: "human", scopes: ["operate"], projects: [process.cwd()] } } as unknown as ConnectionContext;
    const deps = { db } as unknown as SessionDeps;
    let code: unknown;
    try {
      assertProjectAccess("runs.cancel", { runId: "run-unrecorded" }, ctx, deps);
    } catch (e) {
      code = (e as { code?: unknown }).code;
    }
    expect(code).toBe(-32003);
    db.close();
  });
});
