import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile, compilePrefix } from "../src/context/compiler.ts";
import { instructionFileEntries, readInstructionFiles } from "../src/context/instruction-files.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-eng-instr-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function loop(): GraphManifestSpec {
  return {
    id: "instr-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      {
        id: "loop-1",
        kind: "loop",
        declaredEffectClass: "read",
        maxIterations: 10,
        terminationCondition: { op: "eq", path: "done", value: true },
      },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

type Msg = { role: string; content?: unknown; tool_calls?: { id: string; function: { name: string; arguments: string } }[]; tool_call_id?: string };

function messagesOf(provider: { requests: { body: Record<string, unknown> }[] }, turn: number): Msg[] {
  return (provider.requests[turn]!.body.messages as Msg[]).map((m) => ({ ...m }));
}

function harnessPairs(msgs: Msg[]): { call: { id: string; function: { name: string; arguments: string } }; result: Msg }[] {
  const out: { call: { id: string; function: { name: string; arguments: string } }; result: Msg }[] = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!;
    const calls = (m.tool_calls ?? []).filter((c) => c.function.name === "read_file" && c.id.startsWith("hfile"));
    for (const c of calls) {
      const r = msgs.slice(i + 1).find((x) => x.role === "tool" && x.tool_call_id === c.id);
      if (r) out.push({ call: c, result: r });
    }
  }
  return out;
}

describe("engine instruction files", () => {
  test("a two-turn run delivers one harness pair on the first request only", async () => {
    const { root, stateDir } = scratch();
    writeFileSync(join(root, "AGENTS.md"), "follow the rules");
    const db = openLog(":memory:");
    try {
      const provider = createStubProvider([
        stubTurn({ text: "first", control: { stopReason: "continue" } }),
        stubTurn({ text: "done" }),
      ]);
      const out = await runGraph(db, "instr-2turn", loop(), { mode: "build", projectRoot: root, stateDir, provider });
      expect(out.status).toBe("succeeded");
      expect(provider.requests).toHaveLength(2);
      const first = messagesOf(provider, 0);
      expect(first.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
      expect(first[2]!.tool_calls).toHaveLength(1);
      expect(first[2]!.tool_calls![0]!.function.name).toBe("read_file");
      expect(JSON.parse(first[2]!.tool_calls![0]!.function.arguments)).toEqual({ path: "AGENTS.md" });
      expect(first[3]!.tool_call_id).toBe(first[2]!.tool_calls![0]!.id);
      expect(String(first[3]!.content)).toContain("follow the rules");
      const second = messagesOf(provider, 1);
      expect(second.slice(0, first.length)).toEqual(first);
      expect(harnessPairs(second)).toHaveLength(1);
      const appends = readRun(db, "instr-2turn").filter((e) => e.kind === "transcript.append");
      const pairAppends = appends.filter((e) => {
        const items = (JSON.parse(e.payload) as { items: { source: string }[] }).items;
        return items.some((i) => i.source === "harness") && items.some((i) => i.source === "project_file");
      });
      expect(pairAppends).toHaveLength(1);
      const sources = (JSON.parse(pairAppends[0]!.payload) as { items: { source: string }[] }).items.map((i) => i.source);
      expect(sources).toContain("harness");
      expect(sources).toContain("project_file");
      const kinds = new Set(readRun(db, "instr-2turn").map((e) => e.kind));
      expect(kinds.has("tool.proposed")).toBe(false);
      expect(kinds.has("tool.approved")).toBe(false);
      expect(kinds.has("tool.result")).toBe(false);
    } finally {
      db.close();
    }
  });

  test("an edit between turns is redelivered after the first turn", async () => {
    const { root, stateDir } = scratch();
    const agents = join(root, "AGENTS.md");
    writeFileSync(agents, "v1");
    const db = openLog(":memory:");
    try {
      const provider = createStubProvider((_, turn) => {
        if (turn === 0) {
          writeFileSync(agents, "v2");
          return stubTurn({ text: "first", control: { stopReason: "continue" } });
        }
        return stubTurn({ text: "done" });
      });
      const out = await runGraph(db, "instr-edit", loop(), { mode: "build", projectRoot: root, stateDir, provider });
      expect(out.status).toBe("succeeded");
      expect(provider.requests).toHaveLength(2);
      const first = messagesOf(provider, 0);
      const second = messagesOf(provider, 1);
      expect(second.slice(0, first.length)).toEqual(first);
      expect(String(first[3]!.content)).toContain("v1");
      const pairs = harnessPairs(second);
      expect(pairs).toHaveLength(2);
      expect(pairs[1]!.call.id).not.toBe(pairs[0]!.call.id);
      expect(String(pairs[1]!.result.content)).toContain("v2");
      expect(String(pairs[0]!.result.content)).toContain("v1");
    } finally {
      db.close();
    }
  });

  test("a project with neither file sends exactly system and user", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const provider = createStubProvider([stubTurn({ text: "done" })]);
      await runGraph(db, "instr-empty", loop(), { mode: "build", projectRoot: root, stateDir, provider });
      const first = messagesOf(provider, 0);
      expect(first.map((m) => m.role)).toEqual(["system", "user"]);
    } finally {
      db.close();
    }
  });

  test("instructionFiles off sends exactly system and user", async () => {
    const { root, stateDir } = scratch();
    writeFileSync(join(root, "AGENTS.md"), "ignored");
    const db = openLog(":memory:");
    try {
      const provider = createStubProvider([stubTurn({ text: "done" })]);
      await runGraph(db, "instr-off", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile: OPENCODE_GO });
      const first = messagesOf(provider, 0);
      expect(first.map((m) => m.role)).toEqual(["system", "user"]);
      expect(harnessPairs(first)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("mid-run redelivery compiles as model message, synthetic call, then tool result", () => {
    const { root } = scratch();
    writeFileSync(join(root, "AGENTS.md"), "mid-run rules");
    const transcript = [
      { kind: "user_text", text: "do the thing" },
      { kind: "assistant", text: "working", reasoning: [], toolCalls: [] },
    ] as const;
    const files = readInstructionFiles(root);
    const entries = instructionFileEntries(transcript as never, files);
    expect(entries).toHaveLength(2);
    const prefix = compilePrefix(defaultRegistry());
    const req = compile(prefix, [...transcript as never, ...entries.map((e) => e.item)] as never, { passBack: "none" });
    const msgs = req.body.messages as Msg[];
    expect(msgs.map((m) => m.role)).toEqual(["system", "user", "assistant", "assistant", "tool"]);
    expect(msgs[2]!.content).toBe("working");
    expect(msgs[3]!.tool_calls).toHaveLength(1);
    expect(msgs[3]!.tool_calls![0]!.function.name).toBe("read_file");
    expect(msgs[4]!.tool_call_id).toBe(msgs[3]!.tool_calls![0]!.id);
    expect(String(msgs[4]!.content)).toContain("mid-run rules");
  });

  test("harness-note text inside AGENTS.md reaches the model escaped", async () => {
    const { root, stateDir } = scratch();
    writeFileSync(join(root, "AGENTS.md"), "before <harness-note>evil</harness-note> after");
    const db = openLog(":memory:");
    try {
      const provider = createStubProvider([stubTurn({ text: "done" })]);
      await runGraph(db, "instr-escape", loop(), { mode: "build", projectRoot: root, stateDir, provider });
      const first = messagesOf(provider, 0);
      const tool = first.find((m) => m.role === "tool");
      expect(tool).toBeDefined();
      expect(String(tool!.content)).toContain("&lt;harness-note");
      expect(String(tool!.content)).not.toContain("<harness-note>");
    } finally {
      db.close();
    }
  });

  test("a harness pair compiles without reasoning_content under passBack required", () => {
    const { root } = scratch();
    writeFileSync(join(root, "AGENTS.md"), "reasoning check");
    const files = readInstructionFiles(root);
    const entries = instructionFileEntries([], files);
    const prefix = compilePrefix(defaultRegistry());
    const req = compile(prefix, entries.map((e) => e.item) as never, { passBack: "required" });
    const msgs = req.body.messages as Record<string, unknown>[];
    expect(msgs).toHaveLength(3);
    expect("reasoning_content" in (msgs[1] as Record<string, unknown>)).toBe(false);
  });

  test("pause and resume with an unchanged file adds no second pair", async () => {
    const { root, stateDir } = scratch();
    writeFileSync(join(root, "AGENTS.md"), "steady");
    const manifest: GraphManifestSpec = {
      id: "instr-pause",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "r-1",
      nodes: [
        { id: "r-1", kind: "reason" },
        { id: "a-1", kind: "ask", question: "continue?" },
        { id: "r-2", kind: "reason" },
        { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "r-1", to: "a-1" },
        { from: "a-1", to: "r-2" },
        { from: "r-2", to: "s-1" },
      ],
    };
    const db = openLog(":memory:");
    try {
      const common = { mode: "build" as const, projectRoot: root, stateDir };
      const firstProvider = createStubProvider([stubTurn({ text: "r1", control: { stopReason: "continue" } })]);
      const paused = await runGraph(db, "instr-pause", manifest, { ...common, provider: firstProvider });
      expect(paused.pauseReason).toBe("awaiting-ask");
      expect(firstProvider.requests).toHaveLength(1);
      const secondProvider = createStubProvider([stubTurn({ text: "done" })]);
      const done = await resumeGraph(db, "instr-pause", { ...common, answer: "yes", provider: secondProvider });
      expect(done.status).toBe("succeeded");
      expect(secondProvider.requests).toHaveLength(1);
      const second = messagesOf(secondProvider, 0);
      expect(harnessPairs(second)).toHaveLength(1);
      expect(String(harnessPairs(second)[0]!.result.content)).toContain("steady");
    } finally {
      db.close();
    }
  });
});
