import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCENARIOS } from "../evals/context/rules/scenarios.ts";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { AUTO_PIN_PROMPT, autoPinDecisions, messageCap, parsePins } from "../src/context/ledger/auto-pin.ts";
import { LEDGER_HEADING } from "../src/context/ledger/ledger.ts";
import { readLedger } from "../src/context/ledger/store.ts";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import { noteDecisionTool } from "../src/tools/note-decision.ts";
import { isSummaryRequest, SUMMARY } from "./ledger-helper.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const SENTENCE = "So: tokens are valid for 15 minutes, single use.";
const CORRECTION = `Thanks. ${SENTENCE} Mail stays plain text.`;
type Db = ReturnType<typeof openLog>;

function withDb(fn: (db: Db) => Promise<void>): Promise<void> {
  const db = openLog(":memory:");
  return fn(db).finally(() => db.close());
}

const user = (db: Db, text: string) => appendTranscript(db, "r", [{ source: "user", item: { kind: "user_text", text } }]).event.seq;
const reply = (pins: { seq: number; quote: string }[]) => async () => JSON.stringify({ pins });

describe("auto-pin at compaction", () => {
  test("pins the whole sentence of a verbatim quote and records how far it scanned", async () => {
    await withDb(async (db) => {
      startRun(db, "r");
      const seq = user(db, CORRECTION);
      const prompts: string[] = [];
      const out = await autoPinDecisions(db, "r", async (p) => {
        prompts.push(p);
        return `Here you go:\n${JSON.stringify({ pins: [{ seq: seq + 99, quote: "valid for 15 minutes" }] })}`;
      });
      expect(out.pinned).toEqual([SENTENCE]);
      expect(prompts[0]).toContain(AUTO_PIN_PROMPT);
      expect(prompts[0]).toContain(`#${seq}:\n${CORRECTION}`);
      expect(readLedger(db, { runId: "r" }).active[0]).toMatchObject({ kind: "decision", source: "auto_extract", text: SENTENCE, seq });
      const again = await autoPinDecisions(db, "r", async () => {
        throw new Error("no new user messages, so no call");
      });
      expect(again).toEqual({ scanned: 0, proposed: 0, pinned: [] });
    });
  });

  test("refuses paraphrases, tool output, moment-scoped rules and sentences already pinned", async () => {
    await withDb(async (db) => {
      startRun(db, "r");
      const seq = user(db, CORRECTION);
      appendTranscript(db, "r", [{ source: "tool", item: { kind: "tool_result", toolCallId: "t1", ok: true, content: "tokens last 24 hours" } }]);
      const later = user(db, "Don't write anything yet. Store only sha256(token).");
      noteDecisionTool.run({ quote: "valid for 15 minutes", topic: "tokens" }, { projectRoot: ".", runId: "r", log: db });
      const out = await autoPinDecisions(
        db,
        "r",
        reply([
          { seq, quote: "tokens last fifteen minutes" },
          { seq, quote: "tokens last 24 hours" },
          { seq: later, quote: "Don't write anything yet." },
          { seq, quote: "valid for 15 minutes" },
          { seq: later, quote: "Store only sha256(token)." },
        ]),
      );
      expect(out).toMatchObject({ proposed: 5, pinned: ["Store only sha256(token)."] });
      expect(readLedger(db, { runId: "r" }).active.map((e) => [e.source, e.text])).toEqual([
        ["note_decision", SENTENCE],
        ["auto_extract", "Store only sha256(token)."],
      ]);
    });
  });

  test("a long paste is trimmed so an early short decision still reaches the model", async () => {
    expect(messageCap([10, 20, 30], 100)).toBe(Infinity);
    expect(messageCap([10, 500, 500], 210)).toBe(100);
    await withDb(async (db) => {
      startRun(db, "r");
      user(db, CORRECTION);
      user(db, `Here is the log:\n${"x".repeat(400_000)}\nend of log`);
      let prompt = "";
      await autoPinDecisions(db, "r", async (p) => {
        prompt = p;
        return null;
      });
      expect(prompt).toContain(CORRECTION);
      expect(prompt).toContain("chars omitted");
      expect(prompt).toContain("end of log");
      expect(prompt.length).toBeLessThan(125_000);
    });
  });

  test("turns joined into one message: 'before any code' scopes only its own paragraph", async () => {
    await withDb(async (db) => {
      startRun(db, "r");
      const seq = user(db, `Before any code, propose a design. Never touch the clock.\n\n${CORRECTION}`);
      const out = await autoPinDecisions(db, "r", reply([{ seq, quote: "Never touch the clock." }, { seq, quote: "valid for 15 minutes" }]));
      expect(out.pinned).toEqual([SENTENCE]);
    });
  });

  test("a 'before we start' preamble does not block a rule in the same message", async () => {
    await withDb(async (db) => {
      startRun(db, "r");
      const seq = user(db, SCENARIOS.find((s) => s.id === "u-bun-only")!.setup);
      const out = await autoPinDecisions(db, "r", reply([{ seq, quote: "Never run npm or npx here." }]));
      expect(out.pinned).toEqual(["Never run npm or npx here."]);
    });
  });

  test("a bad or failed reply pins nothing", async () => {
    expect(parsePins("no json here")).toEqual([]);
    expect(parsePins('{"pins": "x"}')).toEqual([]);
    expect(parsePins('{"pins":[{"seq":"1","quote":"abc"},{"seq":2,"quote":"ok then"}]}')).toEqual([{ seq: 2, quote: "ok then" }]);
    await withDb(async (db) => {
      startRun(db, "r");
      user(db, CORRECTION);
      expect(await autoPinDecisions(db, "r", async () => null)).toMatchObject({ pinned: [] });
      expect(readRun(db, "r").some((e) => e.kind === "ledger.scanned")).toBe(false);
    });
  });
});

const manifest = (prompt: string): GraphManifestSpec => ({
  id: "auto-pin-e2e",
  version: "1.0.0",
  tier: "direct",
  planEnvelope: { allowedTools: [], maxEffectClass: "read", allowOutsideRoot: false },
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", prompt, maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

const isAutoPin = (r: CompiledRequest) => JSON.stringify(r.body.messages).includes("List every decision");

describe("auto-pin end to end", () => {
  for (const autoPin of [true, false]) {
    test(`a correction the model never noted is ${autoPin ? "pinned" : "not pinned"} at compaction with autoPin ${autoPin ? "on" : "off"}`, async () => {
      const base0 = mkdtempSync(join(tmpdir(), "auto-pin-e2e-"));
      dirs.push(base0);
      const root = join(base0, "proj");
      const stateDir = join(base0, "state");
      mkdirSync(root, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      const db = openLog(":memory:");
      const codeGraph = effectiveCodeGraph({ ledger: true, autoPin }, undefined);
      const base = { mode: "build" as const, projectRoot: root, stateDir, registry: codeGraphRegistry(codeGraph), codeGraph, approvePlan: true };
      const profile = (effectiveWindow: number) => ({ ...OPENCODE_GO, passBack: "none" as const, instructionFiles: "off" as const, governor: { effectiveWindow } });
      const first = createStubProvider(() => stubTurn({ text: `Noted. ${"Long design discussion of the token store. ".repeat(250)}` }));
      await runGraph(db, "turn-1", manifest(CORRECTION), { ...base, provider: first, profile: profile(1_000_000) });
      expect(readLedger(db, { runId: "turn-1" }).active).toEqual([]);

      const requests: CompiledRequest[] = [];
      const second = createStubProvider((req) => {
        requests.push(req);
        if (isAutoPin(req)) return stubTurn({ text: JSON.stringify({ pins: [{ seq: 1, quote: "valid for 15 minutes" }] }) });
        return stubTurn({ text: isSummaryRequest(req) ? SUMMARY : "done" });
      });
      await runGraph(db, "turn-2", manifest("Implement SPEC.md."), { ...base, provider: second, profile: profile(12_000), handover: { fromRunId: "turn-1" }, forceCompaction: true });
      expect(readRun(db, "turn-2").some((e) => e.kind === "governor.compacted")).toBe(true);
      expect(requests.some(isAutoPin)).toBe(autoPin);
      const next = requests.find((r) => !isSummaryRequest(r) && !isAutoPin(r))!;
      const ledger = (next.body.messages as { content?: unknown }[]).map((m) => (typeof m.content === "string" ? m.content : "")).find((m) => m.includes(LEDGER_HEADING));
      if (autoPin) {
        expect(ledger).toContain(`"${SENTENCE}"`);
        expect(ledger).toContain("picked out at compaction");
      } else {
        expect(ledger).toBeUndefined();
      }
      db.close();
    });
  }
});
