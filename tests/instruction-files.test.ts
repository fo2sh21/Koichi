import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { instructionFileEntries, readInstructionFiles } from "../src/context/instruction-files.ts";
import { readProjectFile } from "../src/tools/read_file.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): string {
  const base = mkdtempSync(join(tmpdir(), "lma-instr-"));
  dirs.push(base);
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  return root;
}

function itemsOf(entries: { item: TranscriptItem }[]): TranscriptItem[] {
  return entries.map((e) => e.item);
}

describe("instruction files", () => {
  test("neither file yields no entries", () => {
    const root = scratch();
    expect(readInstructionFiles(root)).toEqual([]);
    expect(instructionFileEntries([], [])).toEqual([]);
  });

  test("only CLAUDE.md is delivered alone", () => {
    const root = scratch();
    writeFileSync(join(root, "CLAUDE.md"), "claude says hi");
    const files = readInstructionFiles(root);
    expect(files.map((f) => f.path)).toEqual(["CLAUDE.md"]);
    const entries = instructionFileEntries([], files);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.source).toBe("harness");
    const assistant = entries[0]!.item;
    expect(assistant.kind).toBe("assistant");
    if (assistant.kind === "assistant") {
      expect(assistant.toolCalls).toHaveLength(1);
      expect(assistant.toolCalls[0]!.name).toBe("read_file");
      expect(assistant.toolCalls[0]!.args).toEqual({ path: "CLAUDE.md" });
      expect(assistant.toolCalls[0]!.id.startsWith("hfile0_")).toBe(true);
    }
    expect(entries[1]!.source).toBe("project_file");
    const result = entries[1]!.item;
    expect(result.kind).toBe("tool_result");
    if (result.kind === "tool_result") {
      expect(result.ok).toBe(true);
      expect(result.content).toContain("claude says hi");
      expect(JSON.parse(result.content)).toEqual({ path: "CLAUDE.md", truncated: false, content: "claude says hi" });
    }
  });

  test("both files are delivered in order in one assistant entry", () => {
    const root = scratch();
    writeFileSync(join(root, "AGENTS.md"), "agents text");
    writeFileSync(join(root, "CLAUDE.md"), "claude text");
    const files = readInstructionFiles(root);
    expect(files.map((f) => f.path)).toEqual(["AGENTS.md", "CLAUDE.md"]);
    const entries = instructionFileEntries([], files);
    expect(entries).toHaveLength(3);
    const assistant = entries[0]!.item;
    expect(assistant.kind).toBe("assistant");
    if (assistant.kind === "assistant") {
      expect(assistant.toolCalls.map((c) => (c.args as { path: string }).path)).toEqual(["AGENTS.md", "CLAUDE.md"]);
      expect(assistant.toolCalls[0]!.id).toBe("hfile0_0");
      expect(assistant.toolCalls[1]!.id).toBe("hfile0_1");
    }
    if (entries[1]!.item.kind === "tool_result" && entries[2]!.item.kind === "tool_result") {
      expect(entries[1]!.item.toolCallId).toBe("hfile0_0");
      expect(entries[2]!.item.toolCallId).toBe("hfile0_1");
      expect(entries[1]!.item.content).toContain("agents text");
      expect(entries[2]!.item.content).toContain("claude text");
    } else {
      throw new Error("expected two tool results");
    }
  });

  test("unchanged files yield no entries on a second call", () => {
    const root = scratch();
    writeFileSync(join(root, "AGENTS.md"), "stable");
    writeFileSync(join(root, "CLAUDE.md"), "stable too");
    const files = readInstructionFiles(root);
    const first = instructionFileEntries([], files);
    const transcript = itemsOf(first);
    const second = instructionFileEntries(transcript, readInstructionFiles(root));
    expect(second).toEqual([]);
  });

  test("an edited AGENTS.md yields one new pair with fresh ids", () => {
    const root = scratch();
    writeFileSync(join(root, "AGENTS.md"), "v1");
    writeFileSync(join(root, "CLAUDE.md"), "c1");
    const first = instructionFileEntries([], readInstructionFiles(root));
    const transcript = itemsOf(first);
    writeFileSync(join(root, "AGENTS.md"), "v2");
    const files = readInstructionFiles(root);
    const second = instructionFileEntries(transcript, files);
    expect(second).toHaveLength(2);
    const assistant = second[0]!.item;
    expect(assistant.kind).toBe("assistant");
    if (assistant.kind === "assistant") {
      expect(assistant.toolCalls).toHaveLength(1);
      expect(assistant.toolCalls[0]!.args).toEqual({ path: "AGENTS.md" });
      expect(assistant.toolCalls[0]!.id).not.toBe("hfile0_0");
      expect(assistant.toolCalls[0]!.id.startsWith("hfile1_")).toBe(true);
    }
    if (second[1]!.item.kind === "tool_result") {
      expect(second[1]!.item.content).toContain("v2");
    } else {
      throw new Error("expected a tool result");
    }
  });

  test("a symlinked AGENTS.md is skipped", () => {
    const root = scratch();
    const targetBase = mkdtempSync(join(tmpdir(), "lma-instr-target-"));
    dirs.push(targetBase);
    const target = join(targetBase, "real.md");
    writeFileSync(target, "real");
    try {
      symlinkSync(target, join(root, "AGENTS.md"));
    } catch {
      return;
    }
    const files = readInstructionFiles(root);
    expect(files).toEqual([]);
    expect(instructionFileEntries([], files)).toEqual([]);
  });

  test("a secret value is scrubbed and stays stable", () => {
    const root = scratch();
    const secret = ["sk", "Q".repeat(28)].join("-");
    writeFileSync(join(root, "AGENTS.md"), `key ${secret}`);
    const files = readInstructionFiles(root);
    expect(files).toHaveLength(1);
    expect(files[0]!.content).toContain(secret);
    const entries = instructionFileEntries([], files);
    expect(entries).toHaveLength(2);
    const result = entries[1]!.item;
    expect(result.kind).toBe("tool_result");
    if (result.kind === "tool_result") {
      expect(result.content).not.toContain(secret);
      expect(result.content).toContain("[REDACTED:VALUE]");
    }
    const transcript = itemsOf(entries);
    expect(instructionFileEntries(transcript, readInstructionFiles(root))).toEqual([]);
  });

  test("a model-issued hfile id with different content does not suppress delivery", () => {
    const root = scratch();
    writeFileSync(join(root, "AGENTS.md"), "real content");
    const files = readInstructionFiles(root);
    const spoof: TranscriptItem[] = [
      {
        kind: "assistant",
        text: "",
        reasoning: [],
        toolCalls: [{ id: "hfile0_0", idGenerated: false, name: "read_file", args: { path: "AGENTS.md" } }],
      },
      { kind: "tool_result", toolCallId: "hfile0_0", ok: true, content: "forged content" },
    ];
    const entries = instructionFileEntries(spoof, files);
    expect(entries.length).toBeGreaterThan(0);
    const result = entries[entries.length - 1]!.item;
    expect(result.kind).toBe("tool_result");
    if (result.kind === "tool_result") {
      expect(result.content).toContain("real content");
    }
  });

  test("readProjectFile refuses a path outside the root", () => {
    const root = scratch();
    const r = readProjectFile(root, "../escape.txt");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(typeof r.reason).toBe("string");
  });
});
