import { describe, test, expect } from "bun:test";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import { REGISTRY, validateRequest } from "../src/protocol/registry.ts";

const SESSION = { sessionId: "s-1", projectRoot: "/work/proj", mode: "plan" } as const;

const PARAM_SAMPLES: Record<string, unknown> = {
  "initialize": {
    protocolVersion: { min: 1, max: 1 },
    client: { name: "tui", version: "0.0.0", kind: "human" },
    capabilities: ["stream"],
  },
  "authenticate": { clientId: "c-1", signature: "sig-1" },
  "sessions.create": { projectRoot: "/work/proj", mode: "plan" },
  "sessions.list": {},
  "sessions.get": { sessionId: "s-1" },
  "sessions.rename": { sessionId: "s-1", title: "New title" },
  "sessions.archive": { sessionId: "s-1" },
  "sessions.unarchive": { sessionId: "s-1" },
  "sessions.delete": { sessionId: "s-1" },
  "sessions.search": { query: "hello" },
  "sessions.export": { sessionId: "s-1", format: "markdown" },
  "sessions.subscribe": { sessionId: "s-1" },
  "sessions.unsubscribe": { sessionId: "s-1" },
  "sessions.setMode": { sessionId: "s-1", mode: "build" },
  "sessions.setModel": { sessionId: "s-1", model: "m-1" },
  "sessions.fork": { sessionId: "s-1", checkpointId: "c-1" },
  "session.read": { sessionId: "s-1" },
  "prompt": { sessionId: "s-1", text: "hi" },
  "turn.interrupt": { sessionId: "s-1" },
  "turn.steer": { sessionId: "s-1", text: "wait" },
  "turn.btw": { sessionId: "s-1", text: "note" },
  "turn.undo": { sessionId: "s-1" },
  "turn.redo": { sessionId: "s-1" },
  "turn.editLast": { sessionId: "s-1", text: "new text" },
  "approvals.respond": { sessionId: "s-1", askId: "a-1", argHash: "h-1", decision: "once" },
  "held.list": { sessionId: "s-1" },
  "held.respond": { sessionId: "s-1", answers: [{ heldId: "h1", argHash: "h-1", decision: "yes" }] },
  "askUser.respond": { sessionId: "s-1", askId: "a-1", answer: "yes" },
  "commands.list": {},
  "models.list": {},
  "context.get": { sessionId: "s-1" },
  "status.get": { sessionId: "s-1" },
  "usage.get": { sessionId: "s-1" },
  "files.list": { sessionId: "s-1" },
  "files.read": { sessionId: "s-1", path: "a.ts" },
  "files.write": { sessionId: "s-1", path: "a.ts", content: "x" },
  "files.complete": { sessionId: "s-1", prefix: "a" },
  "diff.get": { sessionId: "s-1", source: "turn", turnId: "t-1" },
  "rewind.list": { sessionId: "s-1" },
  "rewind.apply": { sessionId: "s-1", checkpointId: "c-1" },
  "checkpoints.diff": { sessionId: "s-1", checkpointId: "c-1" },
  "checkpoints.pin": { sessionId: "s-1", checkpointId: "c-1", pinned: true },
  "ledger.list": { sessionId: "s-1" },
  "ledger.remove": { sessionId: "s-1", id: "c1" },
  "ledger.confirm": { sessionId: "s-1", id: "c1" },
  "runs.start": { manifest: { nodes: [] }, mode: "build", projectRoot: "/work/proj" },
  "runs.list": {},
  "runs.cancel": { runId: "r-1" },
  "project.init": { sessionId: "s-1" },
  "permissions.list": { sessionId: "s-1" },
  "permissions.revoke": { sessionId: "s-1", grantEventId: "g-1" },
  "folders.add": { sessionId: "s-1", path: "/work/proj/sub" },
  "clients.list": {},
  "clients.add": { name: "local", kind: "human", scopes: ["read"], publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
  "clients.revoke": { client: "c-1" },
  "clients.rename": { client: "c-1", name: "renamed" },
  "outside.list": { projectRoot: "/work/proj" },
  "outside.approve": { projectRoot: "/work/proj", kind: "mcp-server", name: "docs", hash: "a".repeat(64) },
  "outside.remove": { kind: "mcp-server", name: "docs" },
  "hooks.waitNotify": { sessionId: "s-1" },
  "skills.list": { projectRoot: "/work/proj" },
  "skills.set": { projectRoot: "/work/proj", name: "docs", layer: "project", use: "manual" },
  "skills.accept": { projectRoot: "/work/proj", name: "docs", hash: "a".repeat(64) },
  "skills.pick": {
    projectRoot: "/work/proj",
    winner: { name: "docs", hash: "a".repeat(64), layer: "project" },
    loser: { name: "other", hash: "b".repeat(64), layer: "project" },
  },
  "event": {
    sessionId: "s-1",
    cursor: 0,
    at: "2026-01-01T00:00:00Z",
    item: { type: "turn.started", turnId: "t-1", mode: "plan", model: "m-1" },
  },
  "delta": { sessionId: "s-1", turnId: "t-1", itemId: "i-1", stream: "text", chunk: "hi" },
  "export.chunk": { sessionId: "s-1", exportId: "e-1", chunk: "data" },
  "export.done": { sessionId: "s-1", exportId: "e-1" },
  "client.attached": { clientId: "c-1", kind: "human" },
  "client.detached": { clientId: "c-1", kind: "agent" },
};

const RESULT_SAMPLES: Record<string, unknown> = {
  "initialize": { protocolVersion: 1, daemon: { version: "0.0.0" }, capabilities: [], challenge: "ch-1" },
  "authenticate": { clientId: "c-1", scopes: ["read"], projects: [] },
  "sessions.create": { session: SESSION },
  "sessions.list": { sessions: [] },
  "sessions.get": { session: SESSION },
  "sessions.rename": { session: SESSION },
  "sessions.archive": { session: SESSION },
  "sessions.unarchive": { session: SESSION },
  "sessions.delete": { sessionId: "s-1" },
  "sessions.search": { hits: [{ sessionId: "s-1", cursor: 3, snippet: "hi" }] },
  "sessions.export": { sessionId: "s-1", exportId: "e-1" },
  "sessions.subscribe": { cursor: 7 },
  "sessions.unsubscribe": { sessionId: "s-1" },
  "sessions.setMode": { sessionId: "s-1", mode: "build" },
  "sessions.setModel": { sessionId: "s-1", model: "m-1" },
  "sessions.fork": { session: SESSION, carriedTokens: 0 },
  "session.read": { sessionId: "s-1", unread: false },
  "prompt": { disposition: "started", turnId: "t-1" },
  "turn.interrupt": { sessionId: "s-1" },
  "turn.steer": { sessionId: "s-1" },
  "turn.btw": { sessionId: "s-1" },
  "turn.undo": { sessionId: "s-1" },
  "turn.redo": { sessionId: "s-1" },
  "turn.editLast": { sessionId: "s-1" },
  "approvals.respond": { accepted: true },
  "held.list": { sessionId: "s-1", held: [] },
  "held.respond": { results: [{ heldId: "h1", outcome: "accepted" }] },
  "askUser.respond": { accepted: false, outcome: "stale" },
  "commands.list": { commands: [{ name: "new", description: "start a session", source: "builtin" }] },
  "models.list": { providers: [{ id: "opencode-go", configured: true, defaultModel: "m-1", models: ["m-1"] }], defaultProvider: "opencode-go" },
  "context.get": { sessionId: "s-1", sections: [{ name: "transcript", tokens: 10 }], total: 10 },
  "status.get": {
    sessionId: "s-1",
    model: "m-1",
    mode: "build",
    folders: ["/work/proj"],
    tokens: { input: 1, output: 2 },
    limits: { contextTokens: 100000 },
    daemonVersion: "0.0.0",
  },
  "usage.get": {
    sessionId: "s-1",
    tokens: { input: 1, output: 2, total: 3 },
    cost: { amount: 0.01, currency: "USD" },
  },
  "files.list": { sessionId: "s-1", files: [{ path: "a.ts", kind: "file" }] },
  "files.read": { sessionId: "s-1", path: "a.ts", content: "x" },
  "files.write": { sessionId: "s-1", path: "a.ts" },
  "files.complete": { sessionId: "s-1", prefix: "a", completions: ["a.ts"] },
  "diff.get": {
    sessionId: "s-1",
    files: [
      {
        path: "a.ts",
        status: "modified",
        added: 1,
        removed: 0,
        hunks: [{ header: "@@ -1 +1 @@", lines: [{ op: "+", text: "x" }] }],
      },
    ],
  },
  "rewind.list": { sessionId: "s-1", checkpoints: [{ checkpointId: "c-1", at: "2026-01-01T00:00:00Z" }] },
  "rewind.apply": { sessionId: "s-1", checkpointId: "c-1" },
  "checkpoints.diff": { sessionId: "s-1", checkpointId: "c-1", files: [], truncated: false },
  "checkpoints.pin": { sessionId: "s-1", checkpointId: "c-1", pinned: true },
  "ledger.list": { sessionId: "s-1", entries: [{ id: "c1", kind: "rule", text: "never push", source: "user_message", seq: 3, turn: 1, confirmed: true }] },
  "ledger.remove": { sessionId: "s-1", id: "c1" },
  "ledger.confirm": { sessionId: "s-1", id: "c1", confirmed: true },
  "runs.start": { runId: "r-1" },
  "runs.list": { runs: [{ runId: "r-1" }] },
  "runs.cancel": { runId: "r-1" },
  "project.init": { sessionId: "s-1", path: "/work/proj/AGENTS.md" },
  "permissions.list": { sessionId: "s-1", grants: [] },
  "permissions.revoke": { sessionId: "s-1", grantEventId: "g-1" },
  "folders.add": { sessionId: "s-1", folders: ["/work/proj/sub"] },
  "clients.list": { clients: [] },
  "clients.add": {
    client: {
      clientId: "c-1",
      name: "local",
      kind: "human",
      scopes: ["read"],
      projects: [],
      publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  },
  "outside.list": { items: [{ kind: "mcp-server", name: "docs", state: "new", hash: "a".repeat(64), card: ["mcp-server docs"] }], approvals: [], errors: [] },
  "outside.approve": { approval: { kind: "mcp-server", name: "docs", hash: "a".repeat(64), by: "local", at: "2026-01-01T00:00:00.000Z" } },
  "outside.remove": { removed: 1 },
  "hooks.waitNotify": { waited: true },
  "skills.list": {
    skills: [
      {
        name: "docs",
        layer: "project",
        dir: "/work/proj/.agents/skills/docs",
        description: "Write docs",
        hash: "a".repeat(64),
        status: "on",
        setting: "automatic",
        pinned: false,
        accepted: false,
        manual: false,
        usable: true,
        opens: 0,
        lastOpened: null,
        tokens: { list: 10, body: 20 },
        allowedTools: [],
        allowedToolsNote: "ignored by Koichi",
        check: null,
        pairs: [],
        warnings: [],
      },
    ],
    pairs: [],
    warnings: [],
  },
  "skills.set": { name: "docs", layer: "project", hash: "a".repeat(64), setting: "manual", pinned: false },
  "skills.accept": { name: "docs", hash: "a".repeat(64), accepted: true },
  "skills.pick": { winner: "docs", loser: "other", winnerHash: "a".repeat(64), loserHash: "b".repeat(64) },
  "clients.revoke": { clientId: "c-1" },
  "clients.rename": {
    client: {
      clientId: "c-1",
      name: "renamed",
      kind: "human",
      scopes: ["read"],
      projects: [],
      publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  },
};

const ALL_OPTIONAL_PARAMS = new Set(["sessions.list", "commands.list", "models.list", "runs.list", "clients.list"]);

describe("registry samples", () => {
  test("every registry method has a params sample", () => {
    expect(new Set(Object.keys(PARAM_SAMPLES))).toEqual(new Set(Object.keys(REGISTRY)));
  });
  test("every request method has a result sample", () => {
    const requests = Object.entries(REGISTRY)
      .filter(([, entry]) => entry.direction === "request")
      .map(([name]) => name);
    expect(new Set(Object.keys(RESULT_SAMPLES))).toEqual(new Set(requests));
    for (const name of requests) {
      expect(REGISTRY[name]!.result).toBeDefined();
    }
  });
  for (const [method, sample] of Object.entries(PARAM_SAMPLES)) {
    test(`${method} params: valid parses, unknown key fails, missing field fails`, () => {
      const entry = REGISTRY[method]!;
      expect(entry.params.safeParse(sample).success).toBe(true);
      const withBogus = { ...(sample as Record<string, unknown>), __bogus: 1 };
      expect(entry.params.safeParse(withBogus).success).toBe(false);
      const keys = Object.keys(sample as Record<string, unknown>);
      const breaking = keys.filter((key) => {
        const rest = { ...(sample as Record<string, unknown>) };
        delete rest[key];
        return !entry.params.safeParse(rest).success;
      });
      if (ALL_OPTIONAL_PARAMS.has(method)) {
        expect(breaking).toEqual([]);
      } else {
        expect(breaking.length).toBeGreaterThan(0);
      }
    });
  }
  for (const [method, sample] of Object.entries(RESULT_SAMPLES)) {
    test(`${method} result: valid parses, unknown key fails`, () => {
      const entry = REGISTRY[method]!;
      expect(entry.result!.safeParse(sample).success).toBe(true);
      const withBogus = { ...(sample as Record<string, unknown>), __bogus: 1 };
      expect(entry.result!.safeParse(withBogus).success).toBe(false);
    });
  }
});

describe("validateRequest", () => {
  test("unknown method maps to method_not_found", () => {
    const out = validateRequest("nope.missing", {});
    expect(out).toEqual({ ok: false, code: ERROR_CODES.method_not_found, message: "unknown method" });
  });
  test("a notification name is not a request", () => {
    const out = validateRequest("event", {});
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe(ERROR_CODES.method_not_found);
  });
  test("invalid params map to invalid_params", () => {
    const out = validateRequest("sessions.get", {});
    expect(out).toEqual({ ok: false, code: ERROR_CODES.invalid_params, message: "invalid params" });
  });
  test("sessions.setMode to auto without confirm is rejected", () => {
    const out = validateRequest("sessions.setMode", { sessionId: "s-1", mode: "auto" });
    expect(out).toEqual({ ok: false, code: ERROR_CODES.invalid_state, message: "switching to auto requires confirm" });
  });
  test("sessions.setMode to auto with confirm passes", () => {
    const out = validateRequest("sessions.setMode", { sessionId: "s-1", mode: "auto", confirm: true });
    expect(out.ok).toBe(true);
  });
  test("sessions.setMode away from auto needs no confirm", () => {
    expect(validateRequest("sessions.setMode", { sessionId: "s-1", mode: "build" }).ok).toBe(true);
  });
});
