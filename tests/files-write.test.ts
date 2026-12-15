import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientRpcError, connectLocal, type DaemonClient } from "../src/client/index.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { sessionTurnRuns } from "../src/core/session-projections.ts";
import type { SqlDb as Database } from "../src/core/sqlite.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import type { Credential } from "../src/daemon/auth/credential.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { scripted, type ScriptedTurn } from "./scripted-provider.ts";

const INFO = { name: "files-write", version: "0.0.0", kind: "human" as const };
const SCOPES = ["read", "operate", "approve", "admin"] as const;
/** Event kinds a model turn adds that a file-op direct-graph run never emits. */
const MODEL_ONLY_KINDS = new Set(["model.request", "model.response", "model.turn", "transcript.append"]);

const dirs: string[] = [];
let daemon: Daemon | null = null;
let db: Database | null = null;
const clients: DaemonClient[] = [];

afterEach(closeAll);

async function closeAll(): Promise<void> {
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
}

interface Boot {
  base: string;
  root: string;
  client: DaemonClient;
}

async function boot(script: readonly ScriptedTurn[] = [{ finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]): Promise<Boot> {
  const base = mkdtempSync(join(tmpdir(), "lma-files-write-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "tracked.txt"), "original");
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".git", "config"), "[core]\n");
  db = openLog(":memory:");
  const provider = scripted([...script]);
  daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: () => provider });
  const client = await connectLocal({ stateDir }, INFO);
  clients.push(client);
  return { base, root, client };
}

async function createSession(client: DaemonClient, root: string, mode = "build"): Promise<string> {
  const res = await client.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: root, mode });
  return res.session.sessionId;
}

/** Pump session event items into an array the test can poll. */
function collect(client: DaemonClient): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  void (async () => {
    try {
      for await (const n of client.notifications()) {
        if ((n as { method: string }).method !== "event") continue;
        items.push(((n as unknown) as { params: { item: Record<string, unknown> } }).params.item);
      }
    } catch {}
  })();
  return items;
}

async function waitFor(items: Record<string, unknown>[], pred: (item: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
  const start = Date.now();
  for (;;) {
    const found = items.find(pred);
    if (found) return found;
    if (Date.now() - start > 15000) throw new Error("timed out waiting for daemon event");
    await new Promise((r) => setTimeout(r, 10));
  }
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

function fileOpRunId(sessionId: string): string {
  const runs = sessionTurnRuns(db!, sessionId);
  expect(runs.length).toBeGreaterThan(0);
  return runs[runs.length - 1]!.runId;
}

/** Statuses of the session.turn_ended rows logged against the session run for one file-op run. */
function turnEndedFor(sessionId: string, runId: string): string[] {
  return readRun(db!, sessionId)
    .filter((e) => e.kind === "session.turn_ended")
    .map((e) => JSON.parse(e.payload) as { runId: string; status: string })
    .filter((p) => p.runId === runId)
    .map((p) => p.status);
}

function runKinds(runId: string): string[] {
  return [...new Set(readRun(db!, runId).map((e) => e.kind))].sort();
}

describe("files.write", () => {
  test("writes a new file and replies with its project-relative path", async () => {
    const { root, client } = await boot();
    const sessionId = await createSession(client, root);
    const res = await client.request<{ sessionId: string; path: string }>("files.write", {
      sessionId,
      path: "new.txt",
      content: "hello",
    });
    expect(res).toEqual({ sessionId, path: "new.txt" });
    expect(readFileSync(join(root, "new.txt"), "utf8")).toBe("hello");
    const runId = fileOpRunId(sessionId);
    expect(turnEndedFor(sessionId, runId)).toEqual(["succeeded"]);
    expect(runKinds(runId)).toEqual([
      "checkpoint.created",
      "lease.released",
      "lease.taken",
      "node.entered",
      "plan.state",
      "run.completed",
      "run.status",
      "tool.approved",
      "tool.proposed",
      "tool.result",
      "verifier.passed",
    ]);
    const spoken = projectedTranscript(db!, runId)
      .filter((r) => r.superseded_by === null)
      .map((r) => loadTranscriptItem(db!, r.blob_ref));
    expect(spoken.filter((i) => i.kind === "user_text" || i.kind === "assistant")).toEqual([]);
  });

  test("rejects while a turn is running", async () => {
    const { root, client } = await boot([
      { proposals: [{ tool: "write_file", args: { path: "AGENTS.md", content: "model" } }], tokensIn: 1, tokensOut: 1 },
      { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    const sessionId = await createSession(client, root);
    const items = collect(client);
    await client.request("sessions.subscribe", { sessionId });
    await client.request("prompt", { sessionId, text: "write it" });
    await waitFor(items, (i) => i["type"] === "ask.opened");
    const err = await failsWrite(client, { sessionId, path: "new.txt", content: "late" });
    expect(err.code).toBe(ERROR_CODES.invalid_state);
    expect(err.message).toContain("is running");
    expect(existsSync(join(root, "new.txt"))).toBe(false);
  });

  test("a read-before-write refusal answers forbidden_scope and leaves the file alone", async () => {
    const { root, client } = await boot();
    const sessionId = await createSession(client, root);
    const err = await failsWrite(client, { sessionId, path: "tracked.txt", content: "overwrite" });
    expect(err.code).toBe(ERROR_CODES.forbidden_scope);
    expect(err.message).toContain("before writing it");
    expect(readFileSync(join(root, "tracked.txt"), "utf8")).toBe("original");
    const runId = fileOpRunId(sessionId);
    expect(turnEndedFor(sessionId, runId)).toEqual(["failed"]);
  });

  test("an ask answered once writes the file; deny does not", async () => {
    const { root, client } = await boot();
    const approvedId = await createSession(client, root);
    const items = collect(client);
    await client.request("sessions.subscribe", { sessionId: approvedId });
    const err = await failsWrite(client, { sessionId: approvedId, path: "AGENTS.md", content: "agent rules" });
    expect(err.code).toBe(ERROR_CODES.invalid_state);
    expect(err.message).toContain("awaiting approval");
    const askId = (err.data as { askId?: unknown } | undefined)?.askId;
    expect(typeof askId).toBe("string");
    const opened = await waitFor(items, (i) => i["type"] === "ask.opened" && i["askId"] === askId);
    const respond = await client.request<{ accepted: boolean }>("approvals.respond", {
      sessionId: approvedId,
      askId,
      argHash: opened["argHash"],
      decision: "once",
    });
    expect(respond.accepted).toBe(true);
    const ended = await waitFor(
      items,
      (i) => i["type"] === "turn.ended" && i["turnId"] === opened["turnId"],
    );
    expect(ended["status"]).toBe("succeeded");
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toBe("agent rules");

    const deniedId = await createSession(client, root);
    await client.request("sessions.subscribe", { sessionId: deniedId });
    const derr = await failsWrite(client, { sessionId: deniedId, path: "claude.md", content: "nope" });
    const daskId = (derr.data as { askId?: unknown } | undefined)?.askId;
    expect(typeof daskId).toBe("string");
    const dopened = await waitFor(items, (i) => i["type"] === "ask.opened" && i["askId"] === daskId);
    const drespond = await client.request<{ accepted: boolean }>("approvals.respond", {
      sessionId: deniedId,
      askId: daskId,
      argHash: dopened["argHash"],
      decision: "deny",
      reason: "not now",
    });
    expect(drespond.accepted).toBe(true);
    const dended = await waitFor(
      items,
      (i) => i["type"] === "turn.ended" && i["turnId"] === dopened["turnId"],
    );
    expect(dended["status"]).toBe("failed");
    expect(existsSync(join(root, "claude.md"))).toBe(false);
  });

  test("restricted clients see other projects' sessions as unknown", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-files-write-xproj-"));
    dirs.push(base);
    const rootA = join(base, "proj-a");
    const rootB = join(base, "proj-b");
    const stateDir = join(base, "state");
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    db = openLog(":memory:");
    daemon = await startDaemon({ catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => scripted([{ finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]),
    });
    const local = await connectLocal({ stateDir }, INFO);
    clients.push(local);
    const kp = generateKeyPair();
    const rec = daemon.clients!.pair(db, {
      name: "restricted",
      kind: "human",
      scopes: [...SCOPES],
      projects: [rootA],
      publicKey: kp.publicKey,
    });
    const credential = {
      daemonId: readFileSync(join(stateDir, "daemon-id"), "utf8").trim(),
      clientId: rec.clientId,
      privateKey: kp.privateKey,
      hostFingerprint: fingerprint(readFileSync(join(stateDir, "host.pub"), "utf8").trim()),
    };
    const restricted = await connectLocal({ stateDir, credential }, INFO);
    clients.push(restricted);
    const hidden = await createSession(local, rootB);
    const err = await failsWrite(restricted, { sessionId: hidden, path: "x.txt", content: "x" });
    expect(err.code).toBe(ERROR_CODES.not_found);
    expect(err.message).toBe(`unknown session: ${hidden}`);
    const ghost = await failsWrite(restricted, { sessionId: `deadbeef${Date.now().toString(16)}`, path: "x.txt", content: "x" });
    expect(ghost.code).toBe(ERROR_CODES.not_found);
  });

  test("the same write through a model turn and through files.write decides the same way", async () => {
    const { root, client } = await boot([
      { proposals: [{ tool: "write_file", args: { path: "m-parity.txt", content: "same" } }], tokensIn: 1, tokensOut: 1 },
      { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      { proposals: [{ tool: "write_file", args: { path: "AGENTS.md", content: "agent rules" } }], tokensIn: 1, tokensOut: 1 },
      { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    const modelId = await createSession(client, root);
    const fileOpId = await createSession(client, root);
    const items = collect(client);
    await client.request("sessions.subscribe", { sessionId: modelId });
    await client.request("sessions.subscribe", { sessionId: fileOpId });

    const started = await client.request<{ disposition: string; turnId: string }>("prompt", {
      sessionId: modelId,
      text: "write it",
    });
    await waitFor(items, (i) => i["type"] === "turn.ended" && i["turnId"] === started.turnId);
    const fw = await client.request<{ sessionId: string; path: string }>("files.write", {
      sessionId: fileOpId,
      path: "f-parity.txt",
      content: "same",
    });
    expect(fw).toEqual({ sessionId: fileOpId, path: "f-parity.txt" });
    expect(runKinds(fileOpRunId(fileOpId))).toEqual(runKinds(started.turnId).filter((k) => !MODEL_ONLY_KINDS.has(k)));

    const askModelId = await createSession(client, root);
    const askFileOpId = await createSession(client, root);
    await client.request("sessions.subscribe", { sessionId: askModelId });
    await client.request("sessions.subscribe", { sessionId: askFileOpId });
    await client.request("prompt", { sessionId: askModelId, text: "write the rules" });
    const modelAsk = await waitFor(
      items,
      (i) => i["type"] === "ask.opened" && typeof i["turnId"] === "string" && (i["turnId"] as string).startsWith(askModelId),
    );
    const fwErr = await failsWrite(client, { sessionId: askFileOpId, path: "AGENTS.md", content: "agent rules" });
    expect(fwErr.code).toBe(ERROR_CODES.invalid_state);
    const fileOpAsk = await waitFor(items, (i) => i["type"] === "ask.opened" && i["askId"] === (fwErr.data as { askId: string }).askId);
    expect(fileOpAsk["argHash"]).toBe(modelAsk["argHash"]);
    for (const [sid, ask] of [[askModelId, modelAsk], [askFileOpId, fileOpAsk]] as const) {
      await client.request("approvals.respond", {
        sessionId: sid,
        askId: ask["askId"],
        argHash: ask["argHash"],
        decision: "deny",
        reason: "parity cleanup",
      });
    }
    await waitFor(items, (i) => i["type"] === "turn.ended" && i["turnId"] === modelAsk["turnId"]);
    await waitFor(items, (i) => i["type"] === "turn.ended" && i["turnId"] === fileOpAsk["turnId"]);
  });

  test("denied paths decide the same through a model turn and through files.write", async () => {
    const cases = [
      { path: ".env", content: "K=x", absent: (root: string) => join(root, ".env") },
      { path: "../outside.txt", content: "out", absent: (root: string) => join(root, "..", "outside.txt") },
      { path: ".git/config", content: "changed", absent: (root: string) => join(root, ".git", "config") },
    ];
    for (const c of cases) {
      await closeAll();
      const { root, client } = await boot([
        { proposals: [{ tool: "write_file", args: { path: c.path, content: c.content } }], tokensIn: 1, tokensOut: 1 },
        { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ]);
      const modelId = await createSession(client, root);
      const items = collect(client);
      await client.request("sessions.subscribe", { sessionId: modelId });
      const started = await client.request<{ turnId: string }>("prompt", { sessionId: modelId, text: "write it" });
      await waitFor(items, (i) => i["type"] === "turn.ended" && i["turnId"] === started.turnId);
      const reasons = readRun(db!, started.turnId)
        .filter((e) => e.kind === "tool.denied")
        .map((e) => (JSON.parse(e.payload) as { reason: string }).reason);
      expect(reasons).toHaveLength(1);
      const fileOpId = await createSession(client, root);
      const err = await failsWrite(client, { sessionId: fileOpId, path: c.path, content: c.content });
      expect(err.code).toBe(ERROR_CODES.forbidden_scope);
      expect(err.message).toBe(reasons[0]);
      expect(existsSync(c.absent(root))).toBe(c.path === ".git/config");
      if (c.path === ".git/config") {
        expect(readFileSync(c.absent(root), "utf8")).toBe("[core]\n");
      }
    }
  });

  test("plan mode refuses the write the same way the tool does", async () => {
    const { root, client } = await boot([
      { proposals: [{ tool: "write_file", args: { path: "p-plan.txt", content: "x" } }], tokensIn: 1, tokensOut: 1 },
      { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    const modelId = await createSession(client, root, "plan");
    const items = collect(client);
    await client.request("sessions.subscribe", { sessionId: modelId });
    const started = await client.request<{ turnId: string }>("prompt", { sessionId: modelId, text: "write it" });
    await waitFor(items, (i) => i["type"] === "turn.ended" && i["turnId"] === started.turnId);
    const reasons = readRun(db!, started.turnId)
      .filter((e) => e.kind === "tool.denied")
      .map((e) => (JSON.parse(e.payload) as { reason: string }).reason);
    expect(reasons).toHaveLength(1);
    const fileOpId = await createSession(client, root, "plan");
    const err = await failsWrite(client, { sessionId: fileOpId, path: "p-plan.txt", content: "x" });
    expect(err.code).toBe(ERROR_CODES.forbidden_scope);
    expect(err.message).toBe(reasons[0]);
    expect(existsSync(join(root, "p-plan.txt"))).toBe(false);
  });
});
