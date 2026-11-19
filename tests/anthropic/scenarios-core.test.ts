import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadAttachment } from "../../src/context/attachments.ts";
import { openLog, readRun } from "../../src/core/event-log.ts";
import { verifyProjections } from "../../src/core/projections.ts";
import { runGraph } from "../../src/graph/executor.ts";
import { ANTHROPIC } from "../../src/providers/profiles.ts";
import { cleanDirs, loopManifest, makeAnthropicProvider, makeScratch, PNG_BYTES, SUMMARY_TEXT } from "./helpers.ts";
import { createAnthropicMockServer } from "./mock-server.ts";

const dirs: string[] = [];
afterAll(() => cleanDirs(dirs));

type Msg = { role: string; content: { type: string; [k: string]: unknown }[] };
const msgsOf = (body: Record<string, unknown>) => body.messages as Msg[];

describe("Anthropic mock-wire scenarios 1-4", () => {
  test("1. 4-turn tool loop with empty signed thinking, redacted block, text between calls, and two parallel calls", async () => {
    const { root, stateDir } = makeScratch(dirs);
    writeFileSync(join(root, "a.txt"), "alpha", "utf8");
    writeFileSync(join(root, "b.txt"), "beta", "utf8");
    writeFileSync(join(root, "c.txt"), "gamma", "utf8");

    const mock = createAnthropicMockServer([
      {
        blocks: [
          { type: "thinking", thinking: "" },
          { type: "redacted_thinking", data: "EmwKAhgB_redacted_0" },
          { type: "tool_use", id: "toolu_0a", name: "read_file", input: { path: "a.txt" } },
          { type: "text", text: "between parallel calls" },
          { type: "tool_use", id: "toolu_0b", name: "read_file", input: { path: "b.txt" } },
        ],
      },
      {
        blocks: [
          { type: "thinking", thinking: "read c next" },
          { type: "text", text: "reading gamma" },
          { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "c.txt" } },
        ],
      },
      {
        blocks: [
          { type: "thinking", thinking: "" },
          { type: "tool_use", id: "toolu_2", name: "read_file", input: { path: "a.txt" } },
        ],
      },
      {
        blocks: [
          { type: "thinking", thinking: "finished all reads" },
          { type: "text", text: "done reading" },
        ],
      },
    ]);

    const profile = { ...ANTHROPIC, instructionFiles: "off" as const };
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "anth-s1", loopManifest(), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: makeAnthropicProvider(mock, profile),
        profile,
      });
      expect(out.status).toBe("succeeded");
      expect(out.state.finalAnswer).toBe("done reading");
      expect(mock.requests).toHaveLength(4);
      expect(mock.requests.every((r) => r.status === 200)).toBe(true);
      expect(mock.checkAllAppendOnly()).toEqual({ ok: true });
      for (let i = 0; i < 3; i++) expect(mock.isMessagesBytePrefix(i, i + 1)).toBe(true);

      const secondMsgs = msgsOf(mock.acceptedBodies[1]!);
      expect(secondMsgs[1]!.content.map((b) => b.type)).toEqual(["thinking", "redacted_thinking", "tool_use", "text", "tool_use"]);
      expect(secondMsgs[1]!.content[0]!.thinking).toBe("");
      expect(String(secondMsgs[1]!.content[0]!.signature)).toStartWith("sig:");
      expect(secondMsgs[1]!.content[1]!.data).toBe("EmwKAhgB_redacted_0");
      expect(secondMsgs[2]!.content.map((b) => [b.type, b.tool_use_id])).toEqual([
        ["tool_result", "toolu_0a"],
        ["tool_result", "toolu_0b"],
      ]);
      expect(verifyProjections(db, "anth-s1").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("2. image attachment on the first turn stays intact across subsequent turns", async () => {
    const { root, stateDir } = makeScratch(dirs);
    writeFileSync(join(root, "pic.png"), PNG_BYTES);
    writeFileSync(join(root, "notes.txt"), "hello", "utf8");
    const loaded = loadAttachment("pic.png", { projectRoot: root, stateDir });
    if (!loaded.ok) throw new Error(loaded.reason);

    const mock = createAnthropicMockServer([
      { blocks: [{ type: "thinking", thinking: "saw image" }, { type: "tool_use", id: "toolu_img_1", name: "read_file", input: { path: "notes.txt" } }] },
      { blocks: [{ type: "thinking", thinking: "done" }, { type: "text", text: "image and file checked" }] },
    ]);
    const profile = { ...ANTHROPIC, instructionFiles: "off" as const };
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "anth-s2", loopManifest(), {
        mode: "build",
        projectRoot: root,
        stateDir,
        attachments: [{ part: loaded.part, content: loaded.content }],
        provider: makeAnthropicProvider(mock, profile),
        profile,
      });
      expect(out.status).toBe("succeeded");
      expect(mock.requests).toHaveLength(2);
      expect(mock.requests.every((r) => r.status === 200)).toBe(true);
      expect(mock.checkAllAppendOnly()).toEqual({ ok: true });
      expect(mock.isMessagesBytePrefix(0, 1)).toBe(true);
      const m0 = msgsOf(mock.acceptedBodies[0]!);
      expect(m0[1]!.content).toEqual([
        { type: "text", text: "Attached image: pic.png" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_BYTES.toString("base64") } },
      ]);
      expect(verifyProjections(db, "anth-s2").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("3. instructionFiles pair sends synthetic assistant turn without thinking and is accepted", async () => {
    const { root, stateDir } = makeScratch(dirs);
    writeFileSync(join(root, "AGENTS.md"), "always check tests", "utf8");
    writeFileSync(join(root, "target.txt"), "ok", "utf8");

    const mock = createAnthropicMockServer([
      { blocks: [{ type: "thinking", thinking: "following AGENTS" }, { type: "tool_use", id: "toolu_inst_1", name: "read_file", input: { path: "target.txt" } }] },
      { blocks: [{ type: "thinking", thinking: "complete" }, { type: "text", text: "done" }] },
    ]);
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "anth-s3", loopManifest(), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: makeAnthropicProvider(mock, ANTHROPIC),
        profile: ANTHROPIC,
      });
      expect(out.status).toBe("succeeded");
      expect(mock.requests).toHaveLength(2);
      expect(mock.requests.every((r) => r.status === 200)).toBe(true);
      expect(mock.checkAllAppendOnly()).toEqual({ ok: true });
      expect(mock.isMessagesBytePrefix(0, 1)).toBe(true);
      const m0 = msgsOf(mock.acceptedBodies[0]!);
      expect(m0.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
      expect(m0[1]!.content.map((b) => b.type)).toEqual(["tool_use"]);
      expect(String(m0[1]!.content[0]!.id)).toStartWith("hfile");
      expect(verifyProjections(db, "anth-s3").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("4. compaction accepts summary request and fresh base with no pre-compaction thinking replayed", async () => {
    const { root, stateDir } = makeScratch(dirs);
    for (let i = 0; i < 20; i++) writeFileSync(join(root, `big${i}.txt`), `${i}`.padEnd(2_500, "x"), "utf8");

    let summarized = false;
    let turnCount = 0;
    const mock = createAnthropicMockServer((_body, _reqIdx, info) => {
      if (info.isSummary) {
        summarized = true;
        return { blocks: [{ type: "thinking", thinking: "summarizing history" }, { type: "text", text: SUMMARY_TEXT }] };
      }
      if (summarized) {
        return { blocks: [{ type: "thinking", thinking: "post-compaction thought" }, { type: "text", text: "finished after compaction" }] };
      }
      const idx = turnCount++;
      return {
        blocks: [
          { type: "thinking", thinking: `reading big${idx}` },
          { type: "tool_use", id: `toolu_big_${idx}`, name: "read_file", input: { path: `big${idx}.txt` } },
        ],
      };
    });

    const profile = { ...ANTHROPIC, instructionFiles: "off" as const, governor: { effectiveWindow: 20_000 } };
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "anth-s4", loopManifest(), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: makeAnthropicProvider(mock, profile),
        profile,
      });
      expect(out.status).toBe("succeeded");
      expect(out.state.finalAnswer).toBe("finished after compaction");
      expect(mock.requests.every((r) => r.status === 200)).toBe(true);
      const compacted = readRun(db, "anth-s4").filter((e) => e.kind === "governor.compacted");
      expect(compacted).toHaveLength(1);

      const summaryIdx = mock.requests.findIndex((r) => r.isSummary);
      expect(summaryIdx).toBeGreaterThan(0);
      expect(mock.checkAllAppendOnly(0, summaryIdx + 1)).toEqual({ ok: true });

      const freshBase = msgsOf(mock.acceptedBodies[summaryIdx + 1]!);
      expect(freshBase.map((m) => m.role)).toEqual(["user", "user"]);
      const allBlocks = freshBase.flatMap((m) => m.content);
      expect(allBlocks.some((b) => b.type === "thinking" || b.type === "redacted_thinking")).toBe(false);
      expect(String(freshBase[1]!.content[0]!.text)).toContain("This summary replaces events");
      expect(verifyProjections(db, "anth-s4").ok).toBe(true);
    } finally {
      db.close();
    }
  });
});
