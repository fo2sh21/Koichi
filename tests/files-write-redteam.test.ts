import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientRpcError, connectLocal, type DaemonClient } from "../src/client/index.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { sessionTurnRuns } from "../src/core/session-projections.ts";
import type { SqlDb as Database } from "../src/core/sqlite.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { scripted, type ScriptedTurn } from "./scripted-provider.ts";

describe("files-write-client-read", () => {
const INFO = { name: "files-write-client-read", version: "0.0.0", kind: "human" as const };

const dirs: string[] = [];
let daemon: Daemon | null = null;
let db: Database | null = null;
const clients: DaemonClient[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) {
    try {
      await c.close();
    } catch {}
  }
  if (daemon) await daemon.close();
  daemon = null;
  if (db) db.close();
  db = null;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function boot(script: readonly ScriptedTurn[] = [{ finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]): Promise<{ root: string; stateDir: string; client: DaemonClient }> {
  const base = mkdtempSync(join(tmpdir(), "lma-fw-cread-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "tracked.txt"), "line1\nline2\n");
  db = openLog(":memory:");
  const provider = scripted([...script]);
  daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: () => provider });
  const client = await connectLocal({ stateDir }, INFO);
  clients.push(client);
  return { root, stateDir, client };
}

async function createSession(client: DaemonClient, root: string): Promise<string> {
  const res = await client.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: root, mode: "build" });
  return res.session.sessionId;
}

async function failsWrite(client: DaemonClient, params: unknown): Promise<ClientRpcError> {
  try {
    await client.request("files.write", params);
  } catch (e) {
    expect(e).toBeInstanceOf(ClientRpcError);
    return e as ClientRpcError;
  }
  throw new Error("expected files.write to fail");
}

describe("files.write after a client files.read", () => {
  test("a full client read lets the same client overwrite the file", async () => {
    const { root, client } = await boot();
    const sessionId = await createSession(client, root);
    await client.request("files.read", { sessionId, path: "tracked.txt" });
    const res = await client.request<{ path: string }>("files.write", { sessionId, path: "tracked.txt", content: "new" });
    expect(res.path).toBe("tracked.txt");
    expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("new");
  });

  test("a file changed after the client read is refused", async () => {
    const { root, client } = await boot();
    const sessionId = await createSession(client, root);
    await client.request("files.read", { sessionId, path: "tracked.txt" });
    writeFileSync(join(root, "tracked.txt"), "changed elsewhere");
    const err = await failsWrite(client, { sessionId, path: "tracked.txt", content: "new" });
    expect(err.code).toBe(ERROR_CODES.forbidden_scope);
    expect(err.message).toContain("changed since it was read");
    expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("changed elsewhere");
  });

  test("a range read does not count", async () => {
    const { root, client } = await boot();
    const sessionId = await createSession(client, root);
    await client.request("files.read", { sessionId, path: "tracked.txt", range: { start: 0, end: 1 } });
    const err = await failsWrite(client, { sessionId, path: "tracked.txt", content: "new" });
    expect(err.message).toContain("before writing it");
  });

  test("a read in one session does not count in another", async () => {
    const { root, client } = await boot();
    const a = await createSession(client, root);
    const b = await createSession(client, root);
    await client.request("files.read", { sessionId: a, path: "tracked.txt" });
    const err = await failsWrite(client, { sessionId: b, path: "tracked.txt", content: "new" });
    expect(err.message).toContain("before writing it");
  });

  test("a client read does not enter the model's read set", async () => {
    const { root, client } = await boot([
      { proposals: [{ tool: "write_file", args: { path: "tracked.txt", content: "model" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 },
      { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    const sessionId = await createSession(client, root);
    await client.request("files.read", { sessionId, path: "tracked.txt" });
    await client.request("prompt", { sessionId, text: "overwrite it" });
    const start = Date.now();
    const ended = (): boolean => readRun(db!, sessionId).some((e) => e.kind === "session.turn_ended");
    while (!ended() && Date.now() - start < 15000) await new Promise((r) => setTimeout(r, 20));
    expect(ended()).toBe(true);
    const runs = sessionTurnRuns(db!, sessionId);
    const denied = readRun(db!, runs.at(-1)!.runId).filter((e) => e.kind === "tool.denied");
    expect(denied.length).toBe(1);
    expect(denied[0]!.payload).toContain("before writing it");
    expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("line1\nline2\n");
  });
});
});
