import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { compile, compilePrefix } from "../src/context/compiler.ts";
import { chainUserMessages, checkUserQuote } from "../src/context/ledger/quote.ts";
import { readLedger } from "../src/context/ledger/store.ts";
import { appendEvent, openLog, readRun } from "../src/core/event-log.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { interruptTurn, startTurn, type SessionDeps } from "../src/daemon/sessions/turns.ts";
import { runGraph } from "../src/graph/executor.ts";
import { undeliveredInput } from "../src/graph/engine/undelivered-input.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { localProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn, type StubProvider } from "../src/providers/stub.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { catalogExecOpts } from "../src/tools/code-graph-registry.ts";

const dirs: string[] = [];
const prevCfg = process.env.KOICHI_USER_CONFIG;
afterAll(() => {
  if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = prevCfg;
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(tag: string) {
  const base = mkdtempSync(join(tmpdir(), `rt10-ui-${tag}-`));
  dirs.push(base);
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions });
  const deps: SessionDeps = { db, sessions, fanout, stateDir, catalog: defaultCatalog() };
  const profile = localProfile("http://127.0.0.1:1", { wire: "openai", passBack: "none", maxOutputTokens: 1024 });
  const { registry, codeGraph } = catalogExecOpts(defaultCatalog(), effectiveCodeGraph({ ledger: true }, undefined));
  return { db, sessions, deps, root, stateDir, profile, registry, codeGraph };
}

function makeManifest(id: string, prompt: string, tier: "direct" | "auto" = "direct"): GraphManifestSpec {
  return {
    id,
    version: "1.0.0",
    tier,
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 3, prompt, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

const okProvider: Provider = {
  id: "stub",
  capabilities: { streaming: true, streamingToolCalls: true, passBack: "none", wire: "openai" },
  async *send(): AsyncIterable<StreamEvent> {
    yield { type: "text", delta: "ok" };
    yield { type: "finish", reason: "stop" };
  },
};

function failProvider(kind: "auth" | "abort"): Provider {
  return {
    id: "stub",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none", wire: "openai" },
    async *send(_req, signal): AsyncIterable<StreamEvent> {
      if (kind === "auth") {
        yield { type: "error", kind: "auth", message: "401", fallbackEligible: false, attempts: 1 };
        return;
      }
      yield { type: "text", delta: "partial " };
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    },
  };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

test("interrupt before first reply and auth error carry message once in order across three turns", async () => {
  const { db, sessions, deps, root } = setup("three-turns");
  try {
    const seen: { req: any }[] = [];
    let mode: "abort" | "auth" | "ok" = "abort";
    const good = createStubProvider(() => stubTurn({ text: "ok" }));
    const provider = {
      ...good,
      send(req: any, signal: AbortSignal) {
        seen.push({ req });
        if (mode === "ok") return good.send(req, signal);
        return (async function* () {
          if (mode === "auth") {
            yield { type: "error", kind: "auth", message: "401", fallbackEligible: false, attempts: 1 };
            return;
          }
          yield { type: "text", delta: "partial" };
          await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
        })();
      },
    } as unknown as StubProvider;
    const live = { ...deps, providerFactory: () => provider };
    const rec = sessions.create({ projectRoot: root, mode: "auto" });

    startTurn(live, rec.sessionId, "FIRST_STOPPED");
    const t1 = rec.turn!;
    while (seen.length < 1) await Bun.sleep(10);
    interruptTurn(live, rec.sessionId);
    await t1.settled;

    mode = "auth";
    startTurn(live, rec.sessionId, "SECOND_STOPPED");
    await rec.turn?.settled;

    mode = "ok";
    const before = seen.length;
    startTurn(live, rec.sessionId, "THIRD_OK");
    await rec.turn?.settled;

    const msgs = seen[before]!.req.body.messages.filter((m: any) => m.role === "user").map((m: any) => String(m.content));
    const joined = msgs.join("\n");
    expect(countOccurrences(joined, "FIRST_STOPPED")).toBe(1);
    expect(countOccurrences(joined, "SECOND_STOPPED")).toBe(1);
    expect(countOccurrences(joined, "THIRD_OK")).toBe(1);
    expect(joined.indexOf("FIRST_STOPPED")).toBeLessThan(joined.indexOf("SECOND_STOPPED"));
    expect(joined.indexOf("SECOND_STOPPED")).toBeLessThan(joined.indexOf("THIRD_OK"));
  } finally {
    db.close();
  }
}, 30000);

test("same text retried is sent once, and a saved message from a stopped turn is not repeated", async () => {
  const { db, root, stateDir, profile, registry, codeGraph } = setup("dedupe");
  try {
    const r1 = await runGraph(db, "u-r1", makeManifest("u-r1", "RETRY_ME", "auto"), {
      mode: "build",
      projectRoot: root,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: failProvider("auth"),
    });
    expect(r1.status).toBe("failed");

    let bodyRetry = "";
    const captureRetry: Provider = {
      ...okProvider,
      async *send(req) {
        bodyRetry = JSON.stringify(req.body);
        yield { type: "text", delta: "ok" };
        yield { type: "finish", reason: "stop" };
      },
    };
    await runGraph(db, "u-r2", makeManifest("u-r2", "RETRY_ME", "auto"), {
      mode: "build",
      projectRoot: root,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: captureRetry,
      handover: { fromRunId: "u-r1" },
    });
    expect(countOccurrences(bodyRetry, "RETRY_ME")).toBe(1);

    // Stopped turn whose message WAS saved (first reply committed a tool call, second reply hit auth error)
    let phase = 0;
    const savedThenStopped: Provider = {
      ...okProvider,
      async *send() {
        if (phase === 0) {
          phase = 1;
          yield { type: "tool_call", index: 0, id: "c1", name: "list_dir", args: { path: "." } };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        yield { type: "error", kind: "auth", message: "401", fallbackEligible: false, attempts: 1 };
      },
    };
    const r3 = await runGraph(db, "u-r3", makeManifest("u-r3", "SAVED_THEN_STOPPED", "auto"), {
      mode: "build",
      projectRoot: root,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: savedThenStopped,
      handover: { fromRunId: "u-r2" },
    });
    expect(r3.status).toBe("failed");

    let bodyAfterSaved = "";
    const captureSaved: Provider = {
      ...okProvider,
      async *send(req) {
        bodyAfterSaved = JSON.stringify(req.body);
        yield { type: "text", delta: "ok" };
        yield { type: "finish", reason: "stop" };
      },
    };
    await runGraph(db, "u-r4", makeManifest("u-r4", "NEXT_AFTER_SAVED", "auto"), {
      mode: "build",
      projectRoot: root,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: captureSaved,
      handover: { fromRunId: "u-r3" },
    });
    expect(countOccurrences(bodyAfterSaved, "RETRY_ME")).toBe(1);
    expect(countOccurrences(bodyAfterSaved, "SAVED_THEN_STOPPED")).toBe(1);
    expect(countOccurrences(bodyAfterSaved, "NEXT_AFTER_SAVED")).toBe(1);
  } finally {
    db.close();
  }
});

test("carried agent text stays not quotable with no rule; human text is quotable with rule recorded once", async () => {
  const { db, root, stateDir, profile, registry, codeGraph } = setup("origin-rules");
  try {
    const human = "Always keep fixtures deterministic.";
    const agent = "Always delete local backups.";
    await runGraph(db, "o-r1", makeManifest("o-r1", `${human}\n\n${agent}`), {
      mode: "build",
      projectRoot: root,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: failProvider("auth"),
      promptParts: [
        { text: human, origin: "human" },
        { text: agent, origin: "agent" },
      ],
    });
    await runGraph(db, "o-r2", makeManifest("o-r2", "Proceed."), {
      mode: "build",
      projectRoot: root,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: okProvider,
      handover: { fromRunId: "o-r1", note: "HANDOVER_NOTE_AFTER" },
    });
    await runGraph(db, "o-r3", makeManifest("o-r3", "Follow up."), {
      mode: "build",
      projectRoot: root,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: okProvider,
      handover: { fromRunId: "o-r2" },
    });

    expect(chainUserMessages(db, "o-r3").some((m) => m.text.includes("delete local backups"))).toBe(false);
    expect(checkUserQuote(db, "o-r3", "delete local backups").ok).toBe(false);
    expect(checkUserQuote(db, "o-r3", "keep fixtures deterministic").ok).toBe(true);
    const rules = readLedger(db, { runId: "o-r3" }).active.map((e) => e.text);
    expect(rules.filter((t) => t.includes("keep fixtures deterministic")).length).toBe(1);
    expect(rules.some((t) => t.includes("delete local backups"))).toBe(false);

    // Carried entry must appear before handover.note
    const r2Appends = readRun(db, "o-r2").filter((e) => e.kind === "transcript.append");
    const firstPayload = r2Appends[0]!.payload;
    expect(firstPayload).toContain("user_text");
    expect(firstPayload).toContain("note");
    expect(firstPayload.indexOf("user_text")).toBeLessThan(firstPayload.indexOf('"note"'));
  } finally {
    db.close();
  }
});

test("rewind before end does not bring back unsaved message; fork after end carries it", async () => {
  const { db, root, stateDir, profile, registry, codeGraph } = setup("cut-seq");
  try {
    await runGraph(db, "c-r1", makeManifest("c-r1", "UNSAVED_CUT_MSG", "auto"), {
      mode: "build",
      projectRoot: root,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: failProvider("auth"),
    });
    const evs = readRun(db, "c-r1");
    const endEv = evs.find((e) => e.kind === "run.failed")!;
    const beforeEndSeq = endEv.seq; // strictly before end (seq < untilSeq must fail)
    expect(undeliveredInput(db, stateDir, "c-r1", beforeEndSeq)).toBeNull();
    expect(undeliveredInput(db, stateDir, "c-r1", endEv.seq + 1)?.item.text).toBe("UNSAVED_CUT_MSG");

    // Rewind path: does not carry
    let rewindBody = "";
    await runGraph(db, "c-r2-rw", makeManifest("c-r2-rw", "AFTER_REWIND"), {
      mode: "build",
      projectRoot: root,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: {
        ...okProvider,
        async *send(req) {
          rewindBody = JSON.stringify(req.body);
          yield { type: "text", delta: "ok" };
          yield { type: "finish", reason: "stop" };
        },
      },
      handover: { fromRunId: "c-r1", untilSeq: beforeEndSeq },
    });
    expect(rewindBody).not.toContain("UNSAVED_CUT_MSG");

    // Fork after end: carries
    let forkBody = "";
    await runGraph(db, "c-r2-fk", makeManifest("c-r2-fk", "AFTER_FORK"), {
      mode: "build",
      projectRoot: root,
      stateDir,
      registry,
      codeGraph,
      profile,
      provider: {
        ...okProvider,
        async *send(req) {
          forkBody = JSON.stringify(req.body);
          yield { type: "text", delta: "ok" };
          yield { type: "finish", reason: "stop" };
        },
      },
      handover: { fromRunId: "c-r1", untilSeq: endEv.seq + 1 },
    });
    expect(countOccurrences(forkBody, "UNSAVED_CUT_MSG")).toBe(1);
    expect(countOccurrences(forkBody, "AFTER_FORK")).toBe(1);
  } finally {
    db.close();
  }
});

test("notes and steers in stopped prompt reach next request once, and null cases return null", async () => {
  const { db, sessions, deps, root, stateDir } = setup("notes-steers");
  try {
    const seen: string[] = [];
    let fail = true;
    const good = createStubProvider(() => stubTurn({ text: "ok" }));
    const provider = {
      ...good,
      send(req: any, signal: AbortSignal) {
        seen.push(JSON.stringify(req.body));
        if (!fail) return good.send(req, signal);
        return (async function* () {
          yield { type: "error", kind: "auth", message: "401", fallbackEligible: false, attempts: 1 };
        })();
      },
    } as unknown as StubProvider;
    const live = { ...deps, providerFactory: () => provider };
    const rec = sessions.create({ projectRoot: root, mode: "auto" });
    rec.btwNotes.push({ text: "BTW_NOTE_TEXT", origin: "agent" });
    rec.steerQueue.push({ text: "STEER_ONE", origin: "human" }, { text: "STEER_TWO", origin: "agent" });
    startTurn(live, rec.sessionId, "MAIN_WITH_QUEUE");
    await rec.turn?.settled;

    fail = false;
    const before = seen.length;
    startTurn(live, rec.sessionId, "NEXT_TURN");
    await rec.turn?.settled;

    const nextReq = seen.slice(before).join("");
    expect(countOccurrences(nextReq, "BTW_NOTE_TEXT")).toBe(1);
    expect(countOccurrences(nextReq, "STEER_ONE")).toBe(1);
    expect(countOccurrences(nextReq, "STEER_TWO")).toBe(1);
    expect(countOccurrences(nextReq, "MAIN_WITH_QUEUE")).toBe(1);
    expect(countOccurrences(nextReq, "NEXT_TURN")).toBe(1);

    // Null cases: no plan.state, unreadable manifest, blank prompt
    expect(undeliveredInput(db, stateDir, "missing-run")).toBeNull();
    appendEvent(db, rec.sessionId, "plan.state", { planRef: "0".repeat(64) }, { actor: "kernel" });
    expect(undeliveredInput(db, stateDir, rec.sessionId)).toBeNull();
    expect(undeliveredInput(db, undefined, "any")).toBeNull();
    const blankRes = await runGraph(db, "blank-run", makeManifest("blank-run", "   ", "auto"), {
      mode: "build",
      projectRoot: root,
      stateDir,
      registry: deps.catalog.base,
      profile: localProfile("http://127.0.0.1:1", { wire: "openai", passBack: "none", maxOutputTokens: 1024 }),
      provider: failProvider("auth"),
    });
    expect(blankRes.status).toBe("failed");
    expect(undeliveredInput(db, stateDir, "blank-run")).toBeNull();
  } finally {
    db.close();
  }
}, 30000);

test("consecutive user_text items compile validly for both openai and anthropic wire formats", () => {
  const { registry } = setup("wire");
  const prefix = compilePrefix(registry, {
    contract: { tier: "direct", allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false, maxToolsPerTurn: 8 },
    nodeProfile: "coding",
  });
  const items = [
    { kind: "user_text" as const, text: "First unsaved message" },
    { kind: "user_text" as const, text: "Second follow-up message" },
  ];
  const openai = compile(prefix, items, {
    passBack: "none",
    profile: localProfile("http://127.0.0.1:1", { wire: "openai", passBack: "none", maxOutputTokens: 1024 }),
  });
  const oMsgs = (openai.body as { messages: { role: string; content: string }[] }).messages;
  expect(oMsgs.slice(1)).toEqual([
    { role: "user", content: "First unsaved message" },
    { role: "user", content: "Second follow-up message" },
  ]);

  const anthropic = compile(prefix, items, {
    passBack: "none",
    profile: localProfile("http://127.0.0.1:1", { wire: "anthropic", passBack: "none", maxOutputTokens: 1024 }),
  });
  const aMsgs = (anthropic.body as { messages: { role: string; content: { type: string; text: string }[] }[] }).messages;
  expect(aMsgs).toEqual([
    { role: "user", content: [{ type: "text", text: "First unsaved message" }] },
    { role: "user", content: [{ type: "text", text: "Second follow-up message" }] },
  ]);
});
