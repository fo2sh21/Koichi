import { defaultRegistry } from "../../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLog, readRun } from "../../src/core/event-log.ts";
import { projectedTranscript, verifyProjections } from "../../src/core/projections.ts";
import { loadTranscriptItem } from "../../src/core/transcript.ts";
import { resumeGraph, runGraph } from "../../src/graph/executor.ts";
import { ANTHROPIC } from "../../src/providers/profiles.ts";
import { auditRun, replayRun } from "../../src/runtime/cli.ts";
import { cleanDirs, loopManifest, makeAnthropicProvider, makeScratch, SUMMARY_TEXT } from "./helpers.ts";
import { createAnthropicMockServer } from "./mock-server.ts";

const dirs: string[] = [];
afterAll(() => cleanDirs(dirs));

type Msg = { role: string; content: { type: string; [k: string]: unknown }[] };
const msgsOf = (body: Record<string, unknown>) => body.messages as Msg[];

describe("Anthropic mock-wire scenarios 5-8", () => {
  test("5. pause and resume mid-run on ask_user continues the exact same byte prefix", async () => {
    const { root, stateDir } = makeScratch(dirs);
    writeFileSync(join(root, "f.txt"), "file content", "utf8");

    const mock = createAnthropicMockServer([
      { blocks: [{ type: "thinking", thinking: "read first" }, { type: "tool_use", id: "toolu_r0", name: "read_file", input: { path: "f.txt" } }] },
      {
        blocks: [
          { type: "thinking", thinking: "need user choice" },
          { type: "tool_use", id: "toolu_ask", name: "ask_user", input: { question: "Which mode?", options: ["A", "B"], why: "choose" } },
        ],
      },
      { blocks: [{ type: "thinking", thinking: "user chose B" }, { type: "tool_use", id: "toolu_r1", name: "read_file", input: { path: "f.txt" } }] },
      { blocks: [{ type: "thinking", thinking: "done after resume" }, { type: "text", text: "completed with B" }] },
    ]);

    const profile = { ...ANTHROPIC, instructionFiles: "off" as const };
    const db = openLog(":memory:");
    try {
      const paused = await runGraph(db, "anth-s5", loopManifest(), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: makeAnthropicProvider(mock, profile),
        profile,
      });
      expect(paused.status).toBe("paused");
      expect(paused.pauseReason).toBe("awaiting-ask");

      const resumed = await resumeGraph(db, "anth-s5", {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: makeAnthropicProvider(mock, profile),
        profile,
        answer: "use option B",
      });
      expect(resumed.status).toBe("succeeded");
      expect(resumed.state.finalAnswer).toBe("completed with B");
      expect(mock.requests).toHaveLength(4);
      expect(mock.requests.every((r) => r.status === 200)).toBe(true);
      expect(mock.checkAllAppendOnly()).toEqual({ ok: true });
      for (let i = 0; i < 3; i++) expect(mock.isMessagesBytePrefix(i, i + 1)).toBe(true);
      expect(verifyProjections(db, "anth-s5").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("5b. pause and resume on write_file amendment approval continues the same byte prefix", async () => {
    const { root, stateDir } = makeScratch(dirs);
    writeFileSync(join(root, "f.txt"), "seed", "utf8");

    const mock = createAnthropicMockServer([
      { blocks: [{ type: "thinking", thinking: "read seed" }, { type: "tool_use", id: "toolu_p0", name: "read_file", input: { path: "f.txt" } }] },
      { blocks: [{ type: "thinking", thinking: "write output" }, { type: "tool_use", id: "toolu_p1", name: "write_file", input: { path: "out.txt", content: "approved" } }] },
      { blocks: [{ type: "thinking", thinking: "written" }, { type: "text", text: "write done" }] },
    ]);

    const profile = { ...ANTHROPIC, instructionFiles: "off" as const };
    const manifest = {
      id: "anth-amend",
      version: "1.0.0",
      tier: "direct" as const,
      entryNodeId: "loop-1",
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "file_write" as const, allowOutsideRoot: false },
      nodes: [
        {
          id: "loop-1",
          kind: "loop" as const,
          declaredEffectClass: "file_write" as const,
          maxIterations: 20,
          prompt: "inspect the workspace",
          terminationCondition: { op: "eq" as const, path: "done", value: true },
        },
        { id: "v-1", kind: "verify" as const, verifier: { verifierKind: "file_hash" as const, path: "out.txt" } },
        { id: "stop-1", kind: "stop" as const, stopDisposition: "succeeded" as const },
      ],
      edges: [
        { from: "loop-1", to: "v-1" },
        { from: "v-1", to: "stop-1", when: "pass" as const },
      ],
    };
    const db = openLog(":memory:");
    try {
      const paused = await runGraph(db, "anth-s5-app", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: makeAnthropicProvider(mock, profile),
        profile,
      });
      expect(paused.status).toBe("paused");
      expect(paused.pauseReason).toBe("awaiting-amendment");

      const resumed = await resumeGraph(db, "anth-s5-app", {
        mode: "build",
        projectRoot: root,
        stateDir,
        approveAmendment: true,
        humanApprovalId: "h-anth-1",
        provider: makeAnthropicProvider(mock, profile),
        profile,
      });
      expect(resumed.status).toBe("succeeded");
      expect(readFileSync(join(root, "out.txt"), "utf8")).toBe("approved");
      expect(mock.requests).toHaveLength(3);
      expect(mock.requests.every((r) => r.status === 200)).toBe(true);
      expect(mock.checkAllAppendOnly()).toEqual({ ok: true });
      for (let i = 0; i < 2; i++) expect(mock.isMessagesBytePrefix(i, i + 1)).toBe(true);
      expect(verifyProjections(db, "anth-s5-app").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("6. secret inside a thinking block drops the block, strips the leading run, and later turns stay append-only", async () => {
    const { root, stateDir } = makeScratch(dirs);
    writeFileSync(join(root, "a.txt"), "alpha", "utf8");
    writeFileSync(join(root, "b.txt"), "beta", "utf8");
    writeFileSync(join(root, "c.txt"), "gamma", "utf8");
    const secretVal = ["AKIA", "IOSFODNN7SECRET1"].join("");

    const mock = createAnthropicMockServer([
      { blocks: [{ type: "thinking", thinking: "safe thought 0" }, { type: "tool_use", id: "toolu_s0", name: "read_file", input: { path: "a.txt" } }] },
      { blocks: [{ type: "thinking", thinking: `leaked ${secretVal}` }, { type: "text", text: "reading b" }, { type: "tool_use", id: "toolu_s1", name: "read_file", input: { path: "b.txt" } }] },
      { blocks: [{ type: "thinking", thinking: "safe thought 2" }, { type: "tool_use", id: "toolu_s2", name: "read_file", input: { path: "c.txt" } }] },
      { blocks: [{ type: "thinking", thinking: "safe thought 3" }, { type: "text", text: "all clear" }] },
    ]);

    const profile = { ...ANTHROPIC, instructionFiles: "off" as const };
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "anth-s6", loopManifest(), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: makeAnthropicProvider(mock, profile),
        profile,
      });
      expect(out.status).toBe("succeeded");
      expect(mock.requests).toHaveLength(4);
      expect(mock.requests.every((r) => r.status === 200)).toBe(true);
      expect(mock.checkAllAppendOnly(0, 2)).toEqual({ ok: true });
      expect(mock.checkAllAppendOnly(2, 4)).toEqual({ ok: true });
      expect(mock.isMessagesBytePrefix(2, 3)).toBe(true);

      const req2Msgs = msgsOf(mock.acceptedBodies[2]!);
      expect(req2Msgs[1]!.content.map((b) => b.type)).toEqual(["tool_use"]);
      expect(req2Msgs[3]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);

      const req3Msgs = msgsOf(mock.acceptedBodies[3]!);
      expect(req3Msgs[1]!.content.map((b) => b.type)).toEqual(["tool_use"]);
      expect(req3Msgs[3]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
      expect(req3Msgs[5]!.content.map((b) => b.type)).toEqual(["thinking", "tool_use"]);

      const assistants = projectedTranscript(db, "anth-s6")
        .filter((r) => r.item_kind === "assistant")
        .map((r) => loadTranscriptItem(db, r.blob_ref));
      expect(assistants[1]!.kind === "assistant" && assistants[1]!.reasoning[0]).toEqual({ field: "thinking", text: "", dropped: "secret" });
      expect(JSON.stringify(readRun(db, "anth-s6"))).not.toContain(secretVal);
      expect(auditRun(db, "anth-s6", stateDir, defaultRegistry()).unredactedSecretsFound).toBe(0);
    } finally {
      db.close();
    }
  });

  test("7. usage with large cache_read_input_tokens triggers governor compaction unlike input_tokens alone", async () => {
    const { root, stateDir } = makeScratch(dirs);
    writeFileSync(join(root, "doc.txt"), "x".repeat(7_500), "utf8");

    const runWithCached = async (runId: string, cacheRead: number) => {
      let summarized = false;
      const mock = createAnthropicMockServer((_body, reqIdx, info) => {
        if (info.isSummary) {
          summarized = true;
          return { blocks: [{ type: "text", text: SUMMARY_TEXT }], usage: { input_tokens: 100, output_tokens: 20 } };
        }
        if (reqIdx === 0) {
          return {
            blocks: [{ type: "thinking", thinking: "t0" }, { type: "tool_use", id: "toolu_c0", name: "read_file", input: { path: "doc.txt" } }],
            usage: { input_tokens: 15, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 0, output_tokens: 40 },
          };
        }
        return { blocks: [{ type: "thinking", thinking: "t1" }, { type: "text", text: summarized ? "compacted done" : "plain done" }] };
      });
      const profile = { ...ANTHROPIC, instructionFiles: "off" as const, governor: { effectiveWindow: 12_000 } };
      const db = openLog(":memory:");
      try {
        const out = await runGraph(db, runId, loopManifest(), {
          mode: "build",
          projectRoot: root,
          stateDir,
          provider: makeAnthropicProvider(mock, profile),
          profile,
        });
        expect(out.status).toBe("succeeded");
        expect(mock.requests.every((r) => r.status === 200)).toBe(true);
        const levels = readRun(db, runId).filter((e) => e.kind === "governor.level").map((e) => JSON.parse(e.payload).level);
        const compactions = readRun(db, runId).filter((e) => e.kind === "governor.compacted").length;
        return { levels, compactions };
      } finally {
        db.close();
      }
    };

    const cached = await runWithCached("anth-s7-cached", 6_000);
    expect(cached.levels).toEqual([2]);
    expect(cached.compactions).toBe(1);

    const uncached = await runWithCached("anth-s7-uncached", 0);
    expect(uncached.levels).toEqual([]);
    expect(uncached.compactions).toBe(0);
  });

  test("8. auditRun and replayRun succeed on Anthropic runs including compaction and redacted thinking", async () => {
    const { root, stateDir } = makeScratch(dirs);
    for (let i = 0; i < 16; i++) writeFileSync(join(root, `doc${i}.txt`), `${i}`.padEnd(2_200, "y"), "utf8");

    let summarized = false;
    let turn = 0;
    const mock = createAnthropicMockServer((_body, _idx, info) => {
      if (info.isSummary) {
        summarized = true;
        return { blocks: [{ type: "text", text: SUMMARY_TEXT }], usage: { input_tokens: 200, output_tokens: 50 } };
      }
      if (summarized) {
        return {
          blocks: [{ type: "thinking", thinking: "" }, { type: "redacted_thinking", data: "EmwK_post" }, { type: "text", text: "audited ok" }],
          usage: { input_tokens: 50, cache_read_input_tokens: 100, output_tokens: 15 },
        };
      }
      const n = turn++;
      return {
        blocks: [{ type: "thinking", thinking: "" }, { type: "tool_use", id: `toolu_a${n}`, name: "read_file", input: { path: `doc${n}.txt` } }],
      };
    });

    const profile = { ...ANTHROPIC, instructionFiles: "off" as const, governor: { effectiveWindow: 20_000 } };
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "anth-s8", loopManifest(), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: makeAnthropicProvider(mock, profile),
        profile,
      });
      expect(out.status).toBe("succeeded");

      const audit = auditRun(db, "anth-s8", stateDir, defaultRegistry());
      expect(audit.ok).toBe(true);
      expect(audit.statusMatchesRebuild).toBe(true);
      expect(audit.countersMatchRebuild).toBe(true);
      expect(audit.projectionsMatchRebuild).toBe(true);
      expect(audit.unredactedSecretsFound).toBe(0);
      expect(audit.rewrites).toEqual({ compaction: 1 });
      expect(audit.compactions).toEqual({ ok: 1, failed: 0 });
      expect(audit.findings).toEqual([]);

      const replay = replayRun(db, "anth-s8");
      expect(replay.status).toBe("succeeded");
      expect(replay.tokens).toBeGreaterThan(0);
      expect(replay.eventCount).toBeGreaterThan(0);
      expect(replay.timeline.length).toBe(replay.eventCount);
    } finally {
      db.close();
    }
  });
});
