import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compact } from "../src/context/compaction.ts";
import { compilePrefix } from "../src/context/compiler.ts";
import { openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lane-p-nested-")));
  roots.push(base);
  const state = join(base, "state");
  const project = join(base, "project");
  mkdirSync(state, { recursive: true });
  mkdirSync(project, { recursive: true });
  return { base, state, project };
}

async function seedCompactedRun(dbPath: string, state: string, project: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const path = join(project, rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content, "utf8");
  }
  const db = openLog(dbPath);
  startRun(db, "r1", { tier: "direct" });
  setRunStatus(db, "r1", "approved", "kernel");
  setRunStatus(db, "r1", "running", "kernel");
  const readFiles = Object.keys(files).filter((rel) => !rel.endsWith("AGENTS.md"));
  const toolCalls = readFiles.map((rel, i) => ({
    id: `c${i + 1}`,
    idGenerated: false as const,
    name: "read_file",
    args: { path: rel },
  }));
  appendTranscript(db, "r1", [
    { source: "user", item: { kind: "user_text", text: "read files" } },
    { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls } },
    ...readFiles.map((_, i) => ({
      source: "tool" as const,
      item: { kind: "tool_result" as const, toolCallId: `c${i + 1}`, ok: true, content: "hello" },
    })),
  ]);
  await compact(db, "r1", {
    prefixBytes: compilePrefix(defaultCatalog().base),
    target: 1,
    mask: { keepTurns: 2, minChars: 500 },
    keepTail: 0,
    strategies: ["summarize"],
    summarize: async () => "Summary without the nested rule.",
  });
  setRunStatus(db, "r1", "succeeded", "kernel");
  return db;
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("nested AGENTS.md across compaction and resume", () => {
  test("is delivered once with its current text after compaction and a handover resume", async () => {
    const { base, state, project } = scratch();
    const dbPath = join(base, "log.sqlite");
    const first = await seedCompactedRun(dbPath, state, project, { "sub/f.txt": "hello", "sub/AGENTS.md": "NESTED_RULE_V1" });
    first.close();

    writeFileSync(join(project, "sub", "AGENTS.md"), "NESTED_RULE_V2_CURRENT", "utf8");
    const db = openLog(dbPath);
    try {
      const p2 = createStubProvider([
        stubTurn({ calls: [{ id: "r2c1", name: "read_file", args: { path: "sub/f.txt" } }] }),
        stubTurn({ text: "done" }),
      ]);
      await runGraph(db, "r2", buildReActGraph({ id: "r2", tier: "direct", prompt: "continue" }), {
        mode: "build",
        projectRoot: project,
        stateDir: state,
        provider: p2,
        registry: defaultCatalog().base,
        attended: true,
        handover: { fromRunId: "r1" },
      });
      expect(p2.requests).toHaveLength(2);
      const firstMessages = JSON.stringify(p2.requests[0]!.body.messages);
      expect(firstMessages).toContain("NESTED_RULE_V2_CURRENT");
      expect(firstMessages).not.toContain("NESTED_RULE_V1");
      expect(occurrences(firstMessages, "NESTED_RULE_V2_CURRENT")).toBe(1);
      const secondMessages = JSON.stringify(p2.requests[1]!.body.messages);
      expect(occurrences(secondMessages, "NESTED_RULE_V2_CURRENT")).toBe(1);
    } finally {
      db.close();
    }
  });

  test("closest nested file still comes last after compaction", async () => {
    const { state, project } = scratch();
    const db = await seedCompactedRun(":memory:", state, project, {
      "sub/f.txt": "hello",
      "sub/AGENTS.md": "SHALLOW_RULE",
      "sub/deep/g.txt": "deep",
      "sub/deep/AGENTS.md": "DEEP_RULE",
    });
    try {
      const p = createStubProvider([stubTurn({ text: "done" })]);
      await runGraph(db, "r2", buildReActGraph({ id: "r2", tier: "direct", prompt: "continue" }), {
        mode: "build",
        projectRoot: project,
        stateDir: state,
        provider: p,
        registry: defaultCatalog().base,
        attended: true,
        handover: { fromRunId: "r1" },
      });
      const messages = JSON.stringify(p.requests[0]!.body.messages);
      expect(occurrences(messages, "SHALLOW_RULE")).toBe(1);
      expect(occurrences(messages, "DEEP_RULE")).toBe(1);
      expect(messages.indexOf("SHALLOW_RULE")).toBeLessThan(messages.indexOf("DEEP_RULE"));
    } finally {
      db.close();
    }
  });
});
