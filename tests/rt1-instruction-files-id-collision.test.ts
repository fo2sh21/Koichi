import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { instructionFileEntries, readInstructionFiles } from "../src/context/instruction-files.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("instruction-files toolCallId collision", () => {
  test("does not emit a duplicate toolCallId when the transcript already contains hfile<n>_0", () => {
    const root = mkdtempSync(join(tmpdir(), "lma-rt1-d8-"));
    dirs.push(root);
    writeFileSync(join(root, "AGENTS.md"), "updated rules", "utf8");

    const transcript: TranscriptItem[] = [
      { kind: "user_text", text: "go" },
      {
        kind: "assistant",
        text: "",
        reasoning: [],
        toolCalls: [{ id: "hfile1_0", idGenerated: false, name: "read_file", args: { path: "AGENTS.md" } }],
      },
      { kind: "tool_result", toolCallId: "hfile1_0", ok: true, content: JSON.stringify({ path: "AGENTS.md", truncated: false, content: "old rules" }) },
    ];

    const entries = instructionFileEntries(transcript, readInstructionFiles(root));
    expect(entries.length).toBeGreaterThan(0);
    const assistant = entries[0]!.item;
    expect(assistant.kind).toBe("assistant");
    if (assistant.kind === "assistant") {
      expect(assistant.toolCalls[0]!.id).not.toBe("hfile1_0");
    }
  });
});
