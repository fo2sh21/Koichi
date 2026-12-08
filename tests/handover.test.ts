import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, finishRun, openLog, readRun, setRunStatus, startRun } from "../src/core/event-log.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { appendTranscript, rewriteTranscript } from "../src/core/transcript.ts";
import { buildHandoverSeed } from "../src/core/handover.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-handover-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function writeManifest(id: string): GraphManifestSpec {
  return {
    id,
    version: "1.0.0",
    tier: "plan",
    entryNodeId: "r-1",
    planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "file_write", allowOutsideRoot: false },
    nodes: [
      { id: "r-1", kind: "reason", declaredEffectClass: "file_write" },
      { id: "v-1", kind: "verify", verifier: { verifierKind: "file_hash", path: "note.txt" } },
      { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [
      { from: "r-1", to: "v-1" },
      { from: "v-1", to: "s-1", when: "pass" },
    ],
  };
}

function textManifest(id: string): GraphManifestSpec {
  return {
    id,
    version: "1.0.0",
    tier: "plan",
    entryNodeId: "r-1",
    planEnvelope: { allowedTools: [], maxEffectClass: "read", allowOutsideRoot: false },
    nodes: [
      { id: "r-1", kind: "reason", declaredEffectClass: "read" },
      { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "r-1", to: "s-1" }],
  };
}

function handoverOf(db: ReturnType<typeof openLog>, runId: string): Record<string, unknown> {
  const ev = readRun(db, runId).find((e) => e.kind === "session.handover");
  expect(ev).toBeDefined();
  return JSON.parse(ev!.payload) as Record<string, unknown>;
}

describe("session handover", () => {
  test("second turn continues transcript and carried read-set allows the write", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const first = await runGraph(db, "turn-1", writeManifest("note-1"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: scripted([{ proposals: [{ tool: "write_file", args: { path: "note.txt", content: "v1" } }], stopReason: "completed" }]),
        approvalsAllow: ["write_file"],
      });
      expect(first.status).toBe("succeeded");

      const second = await runGraph(db, "turn-2", writeManifest("note-2"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: scripted([{ proposals: [{ tool: "write_file", args: { path: "note.txt", content: "v2" } }], stopReason: "completed" }]),
        approvalsAllow: ["write_file"],
        handover: { fromRunId: "turn-1" },
      });
      expect(second.status).toBe("succeeded");
      expect(readFileSync(join(root, "note.txt"), "utf8")).toBe("v2");

      const payload = handoverOf(db, "turn-2");
      expect(payload.fromRunId).toBe("turn-1");
      expect(Array.isArray(payload.transcriptRefs) && (payload.transcriptRefs as unknown[]).length > 0).toBe(true);
      const readSet = payload.readSet as Record<string, string>;
      expect(Object.keys(readSet).some((k) => k.endsWith("note.txt"))).toBe(true);
      expect(typeof (payload.pin as { to: { snapshotHash: string } }).to.snapshotHash).toBe("string");

      const items = projectedTranscript(db, "turn-2").map((r) => loadTranscriptItem(db, r.blob_ref));
      expect(items.some((i) => i.kind === "user_text" && i.text === "Task: note-1")).toBe(true);
      expect(items.filter((i) => i.kind === "user_text").length).toBe(1);
      expect(items.some((i) => i.kind === "summary")).toBe(false);
    } finally {
      db.close();
    }
  });

  test("dangling tool calls pair with synthetic interrupted results", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      startRun(db, "crashed", { tier: "plan" });
      setRunStatus(db, "crashed", "approved", "kernel");
      setRunStatus(db, "crashed", "running", "kernel");
      appendTranscript(db, "crashed", [{ source: "user", item: { kind: "user_text", text: "do it" } }]);
      appendTranscript(db, "crashed", [
        {
          source: "model",
          item: {
            kind: "assistant",
            text: "",
            reasoning: [],
            toolCalls: [{ id: "call-dangle", idGenerated: false, name: "write_file", args: { path: "x.txt" } }],
          },
        },
      ]);
      finishRun(db, "crashed", "run.interrupted", { reason: "daemon_restart" }, "interrupted", { actor: "kernel" });

      const out = await runGraph(db, "after-crash", textManifest("after-crash"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: scripted([{ finalAnswer: "recovered", stopReason: "completed" }]),
        handover: { fromRunId: "crashed" },
      });
      expect(out.status).toBe("succeeded");
      const items = projectedTranscript(db, "after-crash").map((r) => loadTranscriptItem(db, r.blob_ref));
      const synthetic = items.filter((i) => i.kind === "tool_result" && i.synthetic === true);
      expect(synthetic.length).toBe(1);
      expect((synthetic[0] as { toolCallId: string }).toolCallId).toBe("call-dangle");
    } finally {
      db.close();
    }
  });

  test("run_cmd outputs do not cross runs", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const first = await runGraph(
        db,
        "cmd-1",
        {
          ...writeManifest("cmd-1"),
          planEnvelope: { allowedTools: ["run_cmd"], maxEffectClass: "process_spawn", allowOutsideRoot: false },
          nodes: [
            { id: "r-1", kind: "reason", declaredEffectClass: "process_spawn" },
            { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
          ],
          edges: [{ from: "r-1", to: "s-1" }],
        },
        {
          mode: "build",
          projectRoot: root,
          stateDir,
          provider: scripted([{ proposals: [{ tool: "run_cmd", args: { command: "git --version" } }], stopReason: "completed" }]),
          approvalsAllow: ["run_cmd"],
          handover: undefined,
        },
      );
      expect(first.status).toBe("paused");
      expect(first.pauseReason).toBe("awaiting-ask");
      expect(readRun(db, "cmd-1").some((e) => e.kind === "tool.result" && e.payload.includes('"run_cmd"'))).toBe(true);

      const seed = buildHandoverSeed(db, "cmd-1");
      expect(seed.modelWritten).toEqual([]);
      expect(seed.readSet).toEqual({});

      const second = await runGraph(db, "cmd-2", textManifest("cmd-2"), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: scripted([{ finalAnswer: "ok", stopReason: "completed" }]),
        handover: { fromRunId: "cmd-1" },
      });
      expect(second.status).toBe("succeeded");
      const payload = handoverOf(db, "cmd-2");
      expect(payload.modelWritten).toEqual([]);
      expect(payload.readSet).toEqual({});
    } finally {
      db.close();
    }
  });

  test("a cut before a later compaction carries the items live at the cut", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "cut-1");
      const user = (text: string) => ({ source: "user" as const, item: { kind: "user_text" as const, text } });
      const a = appendTranscript(db, "cut-1", [user("one"), user("two")]);
      const cut = a.event.seq + 1;
      const b = appendTranscript(db, "cut-1", [user("three")]);
      rewriteTranscript(db, "cut-1", {
        kind: "compaction",
        reason: "test",
        supersedes: [{ seq: a.event.seq, idx: 0 }, { seq: a.event.seq, idx: 1 }, { seq: b.event.seq, idx: 0 }],
        entries: [user("summary")],
      });
      const texts = (items: ReturnType<typeof buildHandoverSeed>["items"]) => items.map((e) => (e.item as { text: string }).text);
      expect(texts(buildHandoverSeed(db, "cut-1", cut).items)).toEqual(["one", "two"]);
      expect(texts(buildHandoverSeed(db, "cut-1").items)).toEqual(["summary"]);
    } finally {
      db.close();
    }
  });
});
